import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as root from '../src/index.js';
import { complete, completeRequest, LlmFailure } from '../src/index.js';
import type { RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import type { LlmRequest, ProviderCompletionRequest, ToolInvoker } from '../src/types.js';

const repositoryRoot = process.cwd();
const REQUEST_SCHEMA = 'https://schemas.handschuh.dev/llm/request/v1';

// Looked up at call time, so the file loads (and each test fails on its own) while src/testing.ts does not exist yet.
const testingModule = await import('../src/testing.js').catch(() => undefined);

function createScriptedProvider(script: unknown): any {
  assert.ok(testingModule, 'src/testing.ts must exist');
  return (testingModule as unknown as { createScriptedProvider(script: unknown): unknown }).createScriptedProvider(script);
}

/** An in-memory run store, so no test writes a run record to the home directory (FIX-RECORDING-STORE). */
class RecordingStore implements RunStore {
  readonly records: RunRecord[] = [];

  async append(record: RunRecord): Promise<void> {
    this.records.push(structuredClone(record));
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((record) => record.runId === runId);
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    for (const record of this.records) yield { record };
  }
}

function providerRequest(llmPrompt: string, overrides: Partial<ProviderCompletionRequest> = {}): ProviderCompletionRequest {
  return {
    provider: 'fake',
    model: 'test/model',
    thinking: 'low',
    llmPrompt,
    task: llmPrompt,
    messages: [{ role: 'user', content: llmPrompt }],
    files: [],
    ...overrides,
  } as ProviderCompletionRequest;
}

const TOOL = { name: 'lookup', description: 'Look one record up.', inputSchema: JSON.stringify({ type: 'object' }) };
const CALL = { id: 'call-1', name: 'lookup', arguments: { key: 'a' } };
const invoker: ToolInvoker = { async invoke() { return { found: true }; } };

function toolRequest(): LlmRequest {
  return {
    schema: REQUEST_SCHEMA,
    task: 'Look the record up and report.',
    systemPrompt: 'Use the tool.',
    provider: 'fake',
    model: 'requested/model',
    toolOptions: { tools: [TOOL], autoInvoke: true, maxRounds: 3, maxCalls: 8 },
  } as LlmRequest;
}

const FIRST_STEP = {
  content: null,
  toolCalls: [[CALL]],
  decision: 'continue' as const,
  usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 },
  cost: { amount: 0.25, currency: 'USD' },
  model: 'scripted/model',
};
const FINAL_STEP = {
  content: 'The record was found.',
  usage: { inputTokens: 20, outputTokens: 6, cacheReadTokens: 3, cacheWriteTokens: 0 },
  cost: { amount: 0.5, currency: 'USD' },
  model: 'scripted/model',
};

async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'llm-scripted-provider-'));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** FIX-REQUEST-BUNDLE: one request `report` with defaults, prompts and a parameters schema. */
async function writeRequestBundle(directory: string): Promise<string> {
  const requests = join(directory, 'requests');
  const bundle = join(requests, 'report');
  await mkdir(bundle, { recursive: true });
  await Promise.all([
    writeFile(join(bundle, 'report.defaults.json'), JSON.stringify({ provider: 'fake', model: 'test/model', thinking: 'low' })),
    writeFile(join(bundle, 'report.prompt.md'), 'Write one sentence about $${topic}$$.'),
    writeFile(join(bundle, 'report.prompt.system.md'), 'You write about $${topic}$$.'),
    writeFile(join(bundle, 'report.parameters.schema.json'), JSON.stringify({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      required: ['topic'],
      properties: { topic: { type: 'string' } },
    })),
  ]);
  return requests;
}

// SDLC-TEST-CASE: WI-0052-10000000_TC-SUBPATH-EXPORT
test('WI-0052-10000000_TC-SUBPATH-EXPORT exposes createScriptedProvider on the llm/testing subpath and keeps it off the root entry', async () => {
  const manifest = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8')) as { exports: Record<string, unknown> };
  assert.deepEqual(Object.keys(manifest.exports), ['.', './testing']);
  assert.deepEqual(manifest.exports['./testing'], { types: './dist/testing.d.ts', import: './dist/testing.js' });
  assert.deepEqual(manifest.exports['.'], { types: './dist/index.d.ts', import: './dist/index.js' });

  await access(join(repositoryRoot, 'src/testing.ts'));
  assert.ok(testingModule, 'src/testing.ts can be imported');
  assert.deepEqual(Object.keys(testingModule), ['FIXTURE_RESPONSE_VERSIONS', 'FIXTURE_SCENARIOS', 'chatSessionStoreConformance', 'createMemoryChatSessionStore', 'createMemoryRunStore', 'createScriptedProvider', 'requestFixture', 'responseFixture', 'runStoreConformance']);
  assert.equal(typeof testingModule.createScriptedProvider, 'function');

  assert.equal('createScriptedProvider' in root, false);
  assert.equal((root as Record<string, unknown>).createScriptedProvider, undefined);
});

// SDLC-TEST-CASE: WI-0052-10000000_TC-LIST-SCRIPT
test('WI-0052-10000000_TC-LIST-SCRIPT answers from a list in order with the scripted content, tool calls, decision, usage, cost and model', async () => {
  const provider = createScriptedProvider([
    { content: 'first', toolCalls: [[CALL]], decision: 'continue', usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }, cost: { amount: 0.125, currency: 'EUR' }, model: 'scripted/one' },
    { content: 'second' },
    { model: 'scripted/three' },
  ]);
  const request = providerRequest('anything');

  assert.deepEqual(await provider.complete(request), {
    content: 'first',
    toolCalls: [[CALL]],
    decision: 'continue',
    report: { usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }, cost: { amount: 0.125, currency: 'EUR' }, model: 'scripted/one' },
  });

  const second = await provider.complete(request);
  assert.deepEqual(second, { content: 'second', toolCalls: [], decision: 'stop' });
  assert.equal('report' in second, false, 'a response without usage, cost and model has no report');

  const third = await provider.complete(request);
  assert.deepEqual(third, { content: null, toolCalls: [], decision: 'stop', report: { model: 'scripted/three' } });
  assert.deepEqual(third.report, { model: 'scripted/three' });
});

// SDLC-TEST-CASE: WI-0052-10000000_TC-FUNCTION-SCRIPT
test('WI-0052-10000000_TC-FUNCTION-SCRIPT answers from a function of the request', async () => {
  const seen: string[] = [];
  const provider = createScriptedProvider((request: ProviderCompletionRequest) => {
    seen.push(request.llmPrompt);
    return request.llmPrompt === 'alpha'
      ? { content: 'answer to alpha', usage: { inputTokens: 5 }, model: 'scripted/alpha' }
      : { content: 'answer to beta', decision: 'continue', cost: { amount: 2, currency: 'USD' } };
  });

  assert.deepEqual(await provider.complete(providerRequest('alpha')), {
    content: 'answer to alpha',
    toolCalls: [],
    decision: 'stop',
    report: { usage: { inputTokens: 5 }, model: 'scripted/alpha' },
  });
  assert.deepEqual(await provider.complete(providerRequest('beta')), {
    content: 'answer to beta',
    toolCalls: [],
    decision: 'continue',
    report: { cost: { amount: 2, currency: 'USD' } },
  });
  assert.deepEqual(seen, ['alpha', 'beta'], 'the function ran once for each call with that call\'s request');
});

// SDLC-TEST-CASE: WI-0052-10000000_TC-REQUESTS-RECORDED
test('WI-0052-10000000_TC-REQUESTS-RECORDED records every request received, in order, for both script forms', async () => {
  const listed = createScriptedProvider([{ content: 'only' }]);
  const requests = [providerRequest('one'), providerRequest('two', { messages: [{ role: 'user', content: 'second' }] }), providerRequest('three')] as const;
  await listed.complete(requests[0]);
  await assert.rejects(() => listed.complete(requests[1]));
  await assert.rejects(() => listed.complete(requests[2]));
  assert.equal(listed.requests.length, 3);
  assert.deepEqual(listed.requests.map((request: ProviderCompletionRequest) => request.llmPrompt), ['one', 'two', 'three']);
  assert.deepEqual(listed.requests.map((request: ProviderCompletionRequest) => request.messages), requests.map((request) => request.messages));

  const computed = createScriptedProvider((request: ProviderCompletionRequest) => ({ content: request.llmPrompt }));
  await computed.complete(requests[0]);
  await computed.complete(requests[2]);
  assert.equal(computed.requests.length, 2);
  assert.deepEqual(computed.requests.map((request: ProviderCompletionRequest) => request.llmPrompt), ['one', 'three']);

  const fresh = createScriptedProvider([]);
  assert.deepEqual(fresh.requests, [], 'a new provider has received no request');
});

// SDLC-TEST-CASE: WI-0052-10000000_TC-SCRIPT-EXHAUSTED
test('WI-0052-10000000_TC-SCRIPT-EXHAUSTED rejects the call after the last response of a list', async () => {
  const provider = createScriptedProvider([{ content: 'only answer', model: 'scripted/model' }]);
  const first = await provider.complete(providerRequest('one'));
  const snapshot = structuredClone(first);

  await assert.rejects(() => provider.complete(providerRequest('two')), (error: unknown) => {
    assert.ok(error instanceof LlmFailure);
    assert.equal(error.code, 'PROVIDER_REQUEST_FAILED');
    assert.equal(error.phase, 'provider');
    assert.match(error.message, /\b2\b/u, 'the message names the position of the request');
    return true;
  });
  assert.deepEqual(first, snapshot);
  assert.deepEqual(first, { content: 'only answer', toolCalls: [], decision: 'stop', report: { model: 'scripted/model' } });
  assert.equal(provider.requests.length, 2);
  await assert.rejects(() => provider.complete(providerRequest('three')), (error: unknown) => error instanceof LlmFailure && /\b3\b/u.test(error.message));
});

// SDLC-TEST-CASE: WI-0052-10000000_TC-COMPLETE-ORDINARY
test('WI-0052-10000000_TC-COMPLETE-ORDINARY returns an ordinary complete response with run ID, usage, cost and a run record per call', async () => {
  const store = new RecordingStore();
  const provider = createScriptedProvider([FIRST_STEP, FINAL_STEP]);
  const first = await complete(toolRequest(), { provider, toolInvoker: invoker, runStore: store });

  assert.equal(first.status, 'success');
  assert.equal(first.output?.value, 'The record was found.');
  assert.equal(typeof first.runId, 'string');
  assert.notEqual(first.runId, '');
  assert.equal(first.model, 'scripted/model');
  assert.deepEqual(first.usage, { inputTokens: 30, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 1 });
  assert.deepEqual(first.cost, { amount: 0.75, currency: 'USD', source: 'reported' });
  assert.equal(provider.requests.length, 2);

  const second = await complete(toolRequest(), { provider: createScriptedProvider([FIRST_STEP, FINAL_STEP]), toolInvoker: invoker, runStore: store });
  assert.equal(second.status, 'success');
  assert.notEqual(second.runId, first.runId);

  assert.equal(store.records.length, 2);
  assert.deepEqual(store.records.map((record) => record.runId), [first.runId, second.runId]);
});

// SDLC-TEST-CASE: WI-0052-10000000_TC-COMPLETE-REQUEST
test('WI-0052-10000000_TC-COMPLETE-REQUEST returns the scripted result and run fields from completeRequest and records the run', async () => {
  await withDirectory(async (directory) => {
    const requestsDirectory = await writeRequestBundle(directory);
    const store = new RecordingStore();
    const toolCalls = [[CALL, { id: 'call-2', name: 'lookup', arguments: { key: 'b' } }]];
    const provider = createScriptedProvider([{
      content: 'sentence',
      toolCalls,
      decision: 'stop',
      usage: { inputTokens: 7, outputTokens: 3 },
      cost: { amount: 0.5, currency: 'USD' },
      model: 'scripted/model',
    }]);
    const result = await completeRequest({ requestName: 'report', requestsDirectory, parameters: { topic: 'alpha' }, provider, runStore: store });

    assert.equal(result.content, 'sentence');
    assert.deepEqual(result.toolCalls, toolCalls);
    assert.equal(result.decision, 'stop');
    assert.equal(typeof result.runId, 'string');
    assert.notEqual(result.runId, '');
    assert.equal(result.model, 'scripted/model');
    assert.deepEqual(result.usage, { inputTokens: 7, outputTokens: 3 });
    assert.deepEqual(result.cost, { amount: 0.5, currency: 'USD', source: 'reported' });
    assert.deepEqual(result.errors, []);

    assert.equal(provider.requests.length, 1);
    assert.equal(provider.requests[0].provider, 'fake');
    assert.equal(provider.requests[0].model, 'test/model');
    assert.equal(store.records.length, 1);
    assert.equal(store.records[0]!.runId, result.runId);
  });
});

// SDLC-TEST-CASE: WI-0052-10000000_TC-EXHAUSTED-RUN-RECORDED
test('WI-0052-10000000_TC-EXHAUSTED-RUN-RECORDED returns an attempts_exhausted complete response with a run ID and a record when the list is exhausted', async () => {
  const store = new RecordingStore();
  const provider = createScriptedProvider([]);
  const response = await complete({ schema: REQUEST_SCHEMA, task: 'Say hello.', provider: 'fake', model: 'test/model', maxFailedAttempts: 1 } as LlmRequest, { provider, runStore: store });

  assert.equal(response.status, 'attempts_exhausted');
  assert.equal(typeof response.runId, 'string');
  assert.notEqual(response.runId, '');
  assert.ok(response.errors.some((error) => error.code === 'ATTEMPTS_EXHAUSTED'), `errors: ${JSON.stringify(response.errors)}`);
  assert.equal(provider.requests.length, 1);
  assert.equal(store.records.length, 1);
  assert.equal(store.records[0]!.runId, response.runId);
});

// SDLC-TEST-CASE: WI-0052-10000000_TC-DOCS-AND-SAMPLE
test('WI-0052-10000000_TC-DOCS-AND-SAMPLE documents the testing subpath in README.md and SKILL.md and adds a provider-free sample', async () => {
  const readme = await readFile(join(repositoryRoot, 'README.md'), 'utf8');
  const reference = await readFile(join(repositoryRoot, 'docs/testing.md'), 'utf8');
  const heading = /^## (.*llm\/testing.*)$/mu.exec(reference);
  assert.ok(heading, 'docs/testing.md has a section whose heading names llm/testing');
  const start = reference.indexOf(heading[0]);
  const next = reference.indexOf('\n## ', start + 1);
  const guide = reference.slice(start, next === -1 ? undefined : next).replace(/\s+/gu, ' ');
  assert.match(guide, /import \{ createScriptedProvider \} from '@mchandschuh\/llm\/testing'/u, 'shows the import');
  assert.match(guide, /array/u, 'states the list form');
  assert.match(guide, /function of the request/u, 'states the function form');
  for (const member of ['content', 'toolCalls', 'decision', 'usage', 'cost', 'model']) assert.match(guide, new RegExp(`\`${member}\``, 'u'), `names the member ${member}`);
  assert.match(guide, /`requests`/u, 'names the requests record');
  assert.match(guide, /PROVIDER_REQUEST_FAILED/u, 'states the exhausted-script failure');
  assert.match(guide, /samples\/scripted-provider\.mjs/u, 'links the sample');

  const api = readme.slice(readme.indexOf('\n## Library API\n'));
  const apiEnd = api.indexOf('\n## ', 1);
  const apiText = api.slice(0, apiEnd === -1 ? undefined : apiEnd);
  assert.doesNotMatch(apiText.replace(/\s+/gu, ' '), /declares no other subpath/u);
  const library = await readFile(join(repositoryRoot, 'docs/library.md'), 'utf8');
  assert.doesNotMatch(library.replace(/\s+/gu, ' '), /declares no other subpath/u);
  const testingHeading = /^## (.*Testing exports.*)$/mu.exec(library);
  assert.ok(testingHeading, 'docs/library.md has a section of its own for the testing exports');
  const testingStart = library.indexOf(testingHeading[0]);
  const testingEnd = library.indexOf('\n## ', testingStart + 1);
  const testingSection = library.slice(testingStart, testingEnd === -1 ? undefined : testingEnd);
  assert.match(testingSection, /`createScriptedProvider`/u);
  assert.match(testingSection, /experimental/iu);
  for (const tier of ['Stable exports', 'Experimental exports']) {
    const tierStart = apiText.indexOf(`### ${tier}\n`);
    assert.notEqual(tierStart, -1);
    const tierEnd = apiText.indexOf('\n### ', tierStart + 1);
    const tierText = apiText.slice(tierStart, tierEnd === -1 ? undefined : tierEnd);
    assert.doesNotMatch(tierText, /createScriptedProvider/u, `${tier} do not list the testing exports`);
  }

  const skill = await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8');
  assert.match(skill, /llm\/testing/u);
  assert.match(skill, /createScriptedProvider/u);

  const sample = await readFile(join(repositoryRoot, 'samples/scripted-provider.mjs'), 'utf8');
  assert.match(sample, /from '\.\.\/dist\/testing\.js'/u, 'imports the built testing module');
  assert.doesNotMatch(sample, /ClaudeProvider|OpenRouterProvider|createProvider/u, 'imports no real provider');
  assert.match(sample, /runStore/u, 'passes its own run store');
  assert.ok((await readdir(join(repositoryRoot, 'samples'))).includes('scripted-provider.mjs'), 'the sample is a .mjs file directly under samples/, which tests/samples.test.ts discovers');
});
