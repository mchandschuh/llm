import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { printHelp } from '../src/cli/help.js';
import { ClaudeProvider } from '../src/claude-provider.js';
import { LlmFailure } from '../src/errors.js';
import { chatFactory, complete, completeRequest, OpenRouterProvider, REQUEST_SCHEMA, RESPONSE_SCHEMA } from '../src/index.js';
import type { LlmProvider, LlmRequest, ProviderCompletionRequest, ProviderCompletionResponse, ToolInvoker } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const V1_ID = 'https://schemas.handschuh.dev/llm/response/v1';
const V2_ID = 'https://schemas.handschuh.dev/llm/response/v2';
const V3_ID = 'https://schemas.handschuh.dev/llm/response/v3';
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const UNKNOWN_COST = { amount: null, currency: null, source: 'unknown' };
const RUN_FIELDS = ['runId', 'provider', 'model', 'startedAt', 'durationMs', 'usage', 'cost'] as const;

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

async function readJson(path: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Record<string, any>;
}

async function compiled(path: string): Promise<{ readonly schema: Record<string, any>; readonly validate: ValidateFunction }> {
  const schema = await readJson(path);
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return { schema, validate: ajv.compile(schema) };
}

const v2 = await compiled('schemas/response/v2/response.schema.json').catch(() => undefined);
const v3 = await compiled('schemas/response/v3/response.schema.json').catch(() => undefined);

/** The response/v2 validator, or a failing one while the schema file does not exist. */
function validatesV2(value: unknown): boolean {
  return v2 !== undefined && v2.validate(value) === true;
}

function assertV2(value: unknown, label = 'response'): void {
  assert.equal(validatesV2(value), true, `${label} must validate against response/v2: ${JSON.stringify(v2?.validate.errors ?? 'schemas/response/v2 is missing')}`);
}

/** The response/v3 validator, the contract in force: every response that complete, chat and the CLI return validates against it. */
function assertV3(value: unknown, label = 'response'): void {
  assert.equal(v3 !== undefined && v3.validate(value) === true, true, `${label} must validate against response/v3: ${JSON.stringify(v3?.validate.errors ?? 'schemas/response/v3 is missing')}`);
}

function runFieldsOf(response: unknown): Record<string, unknown> {
  const value = response as Record<string, unknown>;
  return Object.fromEntries(RUN_FIELDS.map((field) => [field, value[field]]));
}

function validResponse(): Record<string, any> {
  return {
    schema: V2_ID,
    status: 'success',
    output: { $type: 'string', schema: null, value: 'ok' },
    failedAttempts: 0,
    iterations: 1,
    toolRounds: 0,
    toolCalls: 0,
    toolResults: [],
    errors: [],
    runId: 'run-0001',
    provider: 'claude',
    model: 'sonnet',
    startedAt: '2026-12-17T10:00:00.000Z',
    durationMs: 12,
    usage: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
    cost: { amount: 0.5, currency: 'USD', source: 'reported' },
  };
}

interface Step {
  readonly delayMs?: number;
  readonly error?: Error;
  readonly result?: ProviderCompletionResponse;
}

/** An injected provider that plays its steps in order, repeating the last one. */
class ScriptedProvider implements LlmProvider {
  readonly calls: ProviderCompletionRequest[] = [];

  constructor(private readonly steps: readonly Step[]) {}

  async complete(request: ProviderCompletionRequest): Promise<ProviderCompletionResponse> {
    this.calls.push(request);
    const step = this.steps[Math.min(this.calls.length - 1, this.steps.length - 1)]!;
    if (step.delayMs) await new Promise((resolveDelay) => setTimeout(resolveDelay, step.delayMs));
    if (step.error) throw step.error;
    return step.result!;
  }
}

function reply(content: string | null, report?: Record<string, unknown>): ProviderCompletionResponse {
  return { content, toolCalls: [], decision: 'stop', ...(report === undefined ? {} : { report }) } as ProviderCompletionResponse;
}

/** A plain Error (not an LlmFailure) that carries a report, as a custom provider may throw one. */
function failureWithReport(report?: Record<string, unknown>): Error {
  return Object.assign(new Error('provider unavailable'), report === undefined ? {} : { report });
}

function ordinaryRequest(overrides: Record<string, unknown> = {}): LlmRequest {
  return { schema: REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', provider: 'claude', model: 'sonnet', ...overrides } as LlmRequest;
}

const OUTPUT_SCHEMA = { type: 'object', required: ['ok'], additionalProperties: false, properties: { ok: { type: 'boolean' } } };
const TOOL = { name: 'lookup', description: 'Look one record up.', inputSchema: JSON.stringify({ type: 'object' }) };

function toolRequest(overrides: Record<string, unknown> = {}): LlmRequest {
  return ordinaryRequest({ toolOptions: { tools: [TOOL], autoInvoke: false, maxRounds: 3, maxCalls: 8 }, ...overrides });
}

/** Run `operation` with the named environment variables set and restore them afterwards. */
async function withEnvironment<T>(values: Readonly<Record<string, string>>, operation: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await operation();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface FakeResponse {
  readonly stdout?: unknown;
  readonly stderr?: string;
  readonly exitCode?: number;
}

const success = (fields: Record<string, unknown>): FakeResponse => ({ stdout: { subtype: 'success', is_error: false, ...fields } });

/** FIX-FAKE-CLAUDE: run `operation` against the fake claude CLI configured with `responses`. */
async function withFake<T>(responses: readonly FakeResponse[], operation: (environment: NodeJS.ProcessEnv, log: string) => Promise<T>, extra: Readonly<Record<string, string>> = {}): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-response-v2-fake-'));
  const log = join(root, 'invocations.jsonl');
  const responsesPath = join(root, 'responses.json');
  await writeFile(responsesPath, JSON.stringify(responses));
  try {
    return await withEnvironment({ LLM_CLAUDE_EXECUTABLE: FAKE, FAKE_CLAUDE_RESPONSES: responsesPath, FAKE_CLAUDE_LOG: log, ...extra }, () => operation({ ...process.env }, log));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function claudeRequest(overrides: Partial<ProviderCompletionRequest> = {}): ProviderCompletionRequest {
  return {
    provider: 'claude',
    model: 'sonnet',
    thinking: 'high',
    llmPrompt: '<llmPrompt version="1"><task>Say hello.</task></llmPrompt>',
    task: 'Say hello.',
    messages: [],
    files: [],
    ...overrides,
  };
}

const ENVELOPE_REPORTING = {
  usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 5, cache_creation_input_tokens: 3 },
  total_cost_usd: 0.0123,
  modelUsage: { 'claude-sonnet-test-1': { inputTokens: 11, outputTokens: 7, costUSD: 0.0123 } },
};
const EXPECTED_CLAUDE_REPORT = {
  usage: { inputTokens: 11, outputTokens: 7, cacheReadTokens: 5, cacheWriteTokens: 3 },
  cost: { amount: 0.0123, currency: 'USD' },
  model: 'claude-sonnet-test-1',
};

async function rejectedWith(operation: () => Promise<unknown>): Promise<LlmFailure> {
  try {
    await operation();
  } catch (error) {
    assert.ok(error instanceof LlmFailure, `expected an LlmFailure, got ${String(error)}`);
    return error;
  }
  assert.fail('the call was expected to reject');
}

// ---------------------------------------------------------------------------------------------
// response/v2 schema
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0031-10000000_TC-SCHEMA-ACCEPTS
test('WI-0031-10000000_TC-SCHEMA-ACCEPTS response/v2 accepts its examples and reported and unknown costs, and response/v1 keeps validating its own examples', async () => {
  assert.ok(v2, 'schemas/response/v2/response.schema.json must exist and compile');
  const v1 = await compiled('schemas/response/v1/response.schema.json');
  assert.ok(Array.isArray(v2.schema.examples) && v2.schema.examples.length >= 5);
  for (const example of v2.schema.examples as unknown[]) assertV2(example, 'a response/v2 example');
  for (const example of v1.schema.examples as unknown[]) assert.equal(v1.validate(example), true, JSON.stringify(v1.validate.errors));
  assertV2(validResponse(), 'a reported-cost response with all four usage counts');
  assertV2({ ...validResponse(), usage: {}, cost: UNKNOWN_COST }, 'an unknown-cost response with empty usage');
  assertV2({ ...validResponse(), provider: null, model: null }, 'a response without provider and model');

  assert.equal(RESPONSE_SCHEMA, V3_ID);
  assert.equal(v2.schema.$id, V2_ID);
  assert.equal(v2.schema.properties.schema.const, V2_ID);
  assert.equal(v1.schema.$id, V1_ID);
  assert.equal(v1.schema.properties.schema.const, V1_ID);
  for (const required of v1.schema.required as string[]) assert.ok((v2.schema.required as string[]).includes(required), `v2 must still require ${required}`);
  for (const field of RUN_FIELDS) assert.ok((v2.schema.required as string[]).includes(field), `v2 must require ${field}`);
  for (const property of Object.keys(v1.schema.properties)) assert.ok(property in v2.schema.properties, `v2 must keep ${property}`);
  assert.equal(v2.schema.additionalProperties, false);
});

// SDLC-TEST-CASE: WI-0031-10000000_TC-SCHEMA-REJECTS
test('WI-0031-10000000_TC-SCHEMA-REJECTS response/v2 rejects a missing run field, the v1 identifier, an unknown cost source, an inconsistent cost and an invalid usage', () => {
  assertV2(validResponse(), 'the unmodified document');
  const rejected: Array<readonly [string, Record<string, any>]> = [];
  for (const field of RUN_FIELDS) {
    const copy = validResponse();
    delete copy[field];
    rejected.push([`without ${field}`, copy]);
  }
  rejected.push(['with the response/v1 identifier', { ...validResponse(), schema: V1_ID }]);
  rejected.push(['with cost.source estimated', { ...validResponse(), cost: { amount: 0.5, currency: 'USD', source: 'estimated' } }]);
  rejected.push(['with a reported cost whose amount is null', { ...validResponse(), cost: { amount: null, currency: 'USD', source: 'reported' } }]);
  rejected.push(['with an unknown cost whose amount is 0.5', { ...validResponse(), cost: { amount: 0.5, currency: null, source: 'unknown' } }]);
  rejected.push(['with a negative token count', { ...validResponse(), usage: { inputTokens: -1 } }]);
  rejected.push(['with a usage member outside the four', { ...validResponse(), usage: { totalTokens: 3 } }]);
  assert.equal(rejected.length, 13);
  for (const [label, document] of rejected) assert.equal(validatesV2(document), false, `a response ${label} must be rejected`);
});

// ---------------------------------------------------------------------------------------------
// complete: run identity and timing
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0031-10000000_TC-COMPLETE-RUN-FIELDS
test('WI-0031-10000000_TC-COMPLETE-RUN-FIELDS complete returns runId, provider, reported model, startedAt and durationMs on its ordinary and its tool-capable path', async () => {
  const reporting = (): ScriptedProvider => new ScriptedProvider([{ delayMs: 50, result: reply('ok', { model: 'reported-model' }) }]);
  const measured: Array<{ readonly response: Record<string, any>; readonly before: number; readonly after: number; readonly elapsed: number }> = [];
  for (const request of [ordinaryRequest(), toolRequest()]) {
    const before = Date.now();
    const started = performance.now();
    const response = await complete(request, { provider: reporting() }) as unknown as Record<string, any>;
    const elapsed = performance.now() - started;
    measured.push({ response, before, after: Date.now(), elapsed });
  }
  const [ordinary, tool] = measured;
  for (const { response, before, after, elapsed } of measured) {
    assert.equal(response.status, 'success');
    assertV3(response);
    assert.equal(typeof response.runId, 'string');
    assert.ok(response.runId.length > 0);
    assert.equal(response.provider, 'claude');
    assert.equal(response.model, 'reported-model');
    const startedAt = Date.parse(response.startedAt);
    assert.ok(startedAt >= before && startedAt <= after, `startedAt ${response.startedAt} must lie between ${before} and ${after}`);
    assert.ok(Number.isInteger(response.durationMs));
    assert.ok(response.durationMs >= 40, `durationMs ${response.durationMs} must be at least the delay less 10 ms`);
    assert.ok(response.durationMs <= elapsed + 1, `durationMs ${response.durationMs} must not exceed the elapsed ${elapsed} ms plus 1`);
  }
  assert.notEqual(ordinary!.response.runId, tool!.response.runId);

  const silent = await complete(ordinaryRequest(), { provider: new ScriptedProvider([{ result: reply('ok') }]) }) as unknown as Record<string, any>;
  assertV3(silent);
  assert.equal(silent.model, 'sonnet');
  assert.equal(silent.provider, 'claude');
});

// SDLC-TEST-CASE: WI-0031-10000000_TC-COMPLETE-FAILURE-RUN-FIELDS
test('WI-0031-10000000_TC-COMPLETE-FAILURE-RUN-FIELDS every failure outcome of complete is a valid response/v2 with its own run ID and timing', async () => {
  const aborted = new AbortController();
  aborted.abort();
  const never = new ScriptedProvider([{ result: reply('unused') }]);
  const outcomes: Array<readonly [string, Record<string, any>, boolean]> = [
    ['input_invalid', await complete({ ...ordinaryRequest(), unexpected: true }, { provider: never }) as unknown as Record<string, any>, false],
    ['configuration_error', await complete(ordinaryRequest(), {
      provider: { validate: () => ({ success: false, errors: [{ code: 'CONFIGURATION_INVALID', phase: 'configuration', message: 'Missing configuration.' }] }), complete: never.complete.bind(never) },
    }) as unknown as Record<string, any>, true],
    ['attempts_exhausted', await complete(ordinaryRequest({ maxFailedAttempts: 2 }), { provider: new ScriptedProvider([{ error: failureWithReport() }]) }) as unknown as Record<string, any>, true],
    ['output_invalid', await complete(ordinaryRequest({ outputSchema: OUTPUT_SCHEMA, maxIterations: 2 }), { provider: new ScriptedProvider([{ result: reply('not json') }]) }) as unknown as Record<string, any>, true],
    ['cancelled', await complete(toolRequest(), { provider: never, signal: aborted.signal }) as unknown as Record<string, any>, true],
  ];
  const runIds = new Set<string>();
  for (const [status, response, hasProvider] of outcomes) {
    assert.equal(response.status, status);
    assertV3(response, status);
    assert.ok(typeof response.runId === 'string' && response.runId.length > 0, `${status} needs a runId`);
    runIds.add(response.runId);
    assert.ok(!Number.isNaN(Date.parse(response.startedAt)));
    assert.ok(Number.isInteger(response.durationMs) && response.durationMs >= 0);
    assert.equal(response.provider, hasProvider ? 'claude' : null, `${status} provider`);
    assert.equal(response.model, hasProvider ? 'sonnet' : null, `${status} model`);
  }
  assert.equal(runIds.size, 5);
  assert.equal(never.calls.length, 0);
});

// ---------------------------------------------------------------------------------------------
// complete: usage and cost
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0031-10000000_TC-USAGE-COST-SUMMED
test('WI-0031-10000000_TC-USAGE-COST-SUMMED usage and cost are summed over a failed attempt that carries a report, correction retries and tool rounds', async () => {
  const ordinary = await complete(ordinaryRequest({ outputSchema: OUTPUT_SCHEMA, maxFailedAttempts: 2, maxIterations: 3 }), {
    provider: new ScriptedProvider([
      { error: failureWithReport({ usage: { inputTokens: 4 }, cost: { amount: 0.125, currency: 'USD' } }) },
      { result: reply('not json', { usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 1 }, cost: { amount: 0.25, currency: 'USD' } }) },
      { result: reply('{"ok":true}', { usage: { inputTokens: 20, outputTokens: 3, cacheReadTokens: 4 }, cost: { amount: 0.5, currency: 'USD' } }) },
    ]),
  }) as unknown as Record<string, any>;
  assert.equal(ordinary.status, 'success');
  assert.equal(ordinary.failedAttempts, 1);
  assertV3(ordinary);
  assert.deepEqual(ordinary.usage, { inputTokens: 34, outputTokens: 5, cacheReadTokens: 5 });
  assert.deepEqual(ordinary.cost, { amount: 0.875, currency: 'USD', source: 'reported' });

  const round = { usage: { inputTokens: 7, outputTokens: 1, cacheWriteTokens: 2 }, cost: { amount: 0.125, currency: 'USD' } };
  const invoker: ToolInvoker = { invoke: async () => ({ found: true }) };
  const tool = await complete(toolRequest({ toolOptions: { tools: [TOOL], autoInvoke: true, maxRounds: 3, maxCalls: 8 } }), {
    toolInvoker: invoker,
    provider: new ScriptedProvider([
      { result: { content: null, toolCalls: [[{ id: 'call-1', name: 'lookup', arguments: {} }]], decision: 'continue', report: round } as ProviderCompletionResponse },
      { result: reply('done', round) },
    ]),
  }) as unknown as Record<string, any>;
  assert.equal(tool.status, 'success');
  assert.equal(tool.toolCalls, 1);
  assertV3(tool);
  assert.deepEqual(tool.usage, { inputTokens: 14, outputTokens: 2, cacheWriteTokens: 4 });
  assert.deepEqual(tool.cost, { amount: 0.25, currency: 'USD', source: 'reported' });
});

// SDLC-TEST-CASE: WI-0031-10000000_TC-COST-UNKNOWN
test('WI-0031-10000000_TC-COST-UNKNOWN cost is unknown when any provider call reported no cost or another currency, and a run that reports nothing has empty usage', async () => {
  const options = { outputSchema: OUTPUT_SCHEMA, maxFailedAttempts: 2, maxIterations: 2 };
  const cost = (amount: number, currency: string) => ({ cost: { amount, currency } });
  const run = async (steps: readonly Step[], request: Record<string, unknown> = {}): Promise<Record<string, any>> => (
    await complete(ordinaryRequest({ ...options, ...request }), { provider: new ScriptedProvider(steps) }) as unknown as Record<string, any>
  );
  const cases: Array<readonly [string, Record<string, any>, Record<string, number>]> = [
    ['a', await run([{ error: failureWithReport() }, { result: reply('{"ok":true}', { usage: { inputTokens: 5 }, ...cost(0.5, 'USD') }) }]), { inputTokens: 5 }],
    ['b', await run([{ result: reply('nope', cost(0.5, 'USD')) }, { result: reply('{"ok":true}') }]), {}],
    ['c', await run([{ result: reply('nope', cost(0.5, 'USD')) }, { result: reply('{"ok":true}', cost(0.5, 'EUR')) }]), {}],
    ['d', await run([{ result: reply('{"ok":true}', { usage: { inputTokens: 5 } }) }]), { inputTokens: 5 }],
    ['e', await run([{ result: reply('{"ok":true}') }]), {}],
  ];
  for (const [label, response, usage] of cases) {
    assert.equal(response.status, 'success', label);
    assert.deepEqual(response.errors, [], label);
    assertV3(response, label);
    assert.deepEqual(response.usage, usage, `${label} usage`);
    assert.deepEqual(response.cost, UNKNOWN_COST, `${label} cost`);
  }
  // A report a provider returns is held to the same validity rule as one an error carries: an invalid member is left out and never fails the call.
  const invalidReports: Array<readonly [string, Record<string, unknown>, Record<string, number>]> = [
    ['negative count', { usage: { inputTokens: -1, outputTokens: 2 } }, { outputTokens: 2 }],
    ['non-integer count', { usage: { inputTokens: 1.5, cacheReadTokens: 3 } }, { cacheReadTokens: 3 }],
    ['non-numeric cost', { usage: { inputTokens: 4 }, cost: { amount: 'x', currency: 'USD' } }, { inputTokens: 4 }],
    ['negative cost', { cost: { amount: -0.5, currency: 'USD' } }, {}],
    ['empty model', { model: '', usage: { outputTokens: 7 } }, { outputTokens: 7 }],
  ];
  for (const [label, report, usage] of invalidReports) {
    const response = await run([{ result: reply('{"ok":true}', report) }]);
    assert.equal(response.status, 'success', label);
    assert.deepEqual(response.errors, [], label);
    assertV3(response, label);
    assert.deepEqual(response.usage, usage, `${label} usage`);
    assert.deepEqual(response.cost, UNKNOWN_COST, `${label} cost`);
    assert.equal(response.model, 'sonnet', `${label} model`);
  }
  const noCall = new ScriptedProvider([{ result: reply('unused') }]);
  const invalid = await complete({ ...ordinaryRequest(), unexpected: true }, { provider: noCall }) as unknown as Record<string, any>;
  assert.equal(invalid.status, 'input_invalid');
  assertV3(invalid);
  assert.deepEqual(invalid.usage, {});
  assert.deepEqual(invalid.cost, UNKNOWN_COST);
  assert.equal(noCall.calls.length, 0);
});

// ---------------------------------------------------------------------------------------------
// provider reports
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0031-10000000_TC-CLAUDE-ENVELOPE-REPORT
test('WI-0031-10000000_TC-CLAUDE-ENVELOPE-REPORT the claude provider reads usage, total_cost_usd and modelUsage from the CLI envelope, also from an error envelope and a success envelope it cannot read, and complete returns them', async () => {
  await withFake([success({ result: 'hello', ...ENVELOPE_REPORTING })], async (environment) => {
    const direct = await new ClaudeProvider({ environment }).complete(claudeRequest());
    assert.deepEqual(direct, { content: 'hello', toolCalls: [], decision: 'stop', report: EXPECTED_CLAUDE_REPORT });
    const response = await complete(ordinaryRequest(), {}) as unknown as Record<string, any>;
    assert.equal(response.status, 'success');
    assertV3(response);
    assert.deepEqual(response.usage, EXPECTED_CLAUDE_REPORT.usage);
    assert.deepEqual(response.cost, { amount: 0.0123, currency: 'USD', source: 'reported' });
    assert.equal(response.model, 'claude-sonnet-test-1');
    assert.equal(response.provider, 'claude');
  });

  await withFake([{ exitCode: 1, stdout: { subtype: 'error_during_execution', is_error: true, result: 'the run failed', ...ENVELOPE_REPORTING } }], async (environment) => {
    const failure = await rejectedWith(() => new ClaudeProvider({ environment }).complete(claudeRequest()));
    assert.equal(failure.code, 'PROVIDER_REQUEST_FAILED');
    assert.match(failure.message, /^The claude CLI reported error_during_execution: the run failed$/u);
    assert.deepEqual((failure as { report?: unknown }).report, EXPECTED_CLAUDE_REPORT);
  });

  await withFake([success(ENVELOPE_REPORTING)], async (environment) => {
    const failure = await rejectedWith(() => new ClaudeProvider({ environment }).complete(claudeRequest({ outputSchema: OUTPUT_SCHEMA })));
    assert.equal(failure.code, 'PROVIDER_REQUEST_FAILED');
    assert.match(failure.message, /^The claude CLI returned no structured output that satisfies the requested schema\.$/u);
    assert.deepEqual((failure as { report?: unknown }).report, EXPECTED_CLAUDE_REPORT);
  });
});

// SDLC-TEST-CASE: WI-0031-10000000_TC-CLAUDE-ENVELOPE-WITHOUT-REPORT
test('WI-0031-10000000_TC-CLAUDE-ENVELOPE-WITHOUT-REPORT an envelope without the reporting fields gives today\'s provider result, and invalid values are left out without failing', async () => {
  await withFake([success({ result: 'hello' })], async (environment) => {
    assert.deepEqual(await new ClaudeProvider({ environment }).complete(claudeRequest()), { content: 'hello', toolCalls: [], decision: 'stop' });
  });
  await withFake([success({
    result: 'hello',
    total_cost_usd: '0.5',
    usage: { input_tokens: -3, output_tokens: 4 },
    modelUsage: { 'model-a': {}, 'model-b': {} },
  })], async (environment) => {
    assert.deepEqual(await new ClaudeProvider({ environment }).complete(claudeRequest()), {
      content: 'hello',
      toolCalls: [],
      decision: 'stop',
      report: { usage: { outputTokens: 4 } },
    });
  });
});

/** FIX-STUBBED-FETCH: replace globalThis.fetch with one that replies `body` as JSON, and restore it afterwards. */
async function withFetchReply<T>(body: unknown, operation: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
  try {
    return await operation();
  } finally {
    globalThis.fetch = original;
  }
}

// SDLC-TEST-CASE: WI-0031-10000000_TC-OPENROUTER-REPORT
test('WI-0031-10000000_TC-OPENROUTER-REPORT the openrouter provider reads its usage block and model on the text and the tool path, also from a response body it rejects', async () => {
  const provider = new OpenRouterProvider();
  const textRequest = claudeRequest({ provider: 'openrouter', model: 'openai/test-model', credentials: { apiKey: 'in-memory-key' } });
  const toolsRequest: ProviderCompletionRequest = { ...textRequest, toolOptions: { tools: [], autoInvoke: false, maxRounds: 3, maxCalls: 8 } };
  const report = {
    usage: { inputTokens: 12, outputTokens: 6, cacheReadTokens: 2 },
    cost: { amount: 0.0042, currency: 'USD' },
    model: 'openai/test-model',
  };
  const accounting = { model: 'openai/test-model', usage: { prompt_tokens: 12, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 2 }, cost: 0.0042 } };
  const completion = (message: Record<string, unknown>, finishReason: string, extra: Record<string, unknown> = accounting) => ({
    ...extra,
    choices: [{ finish_reason: finishReason, message: { role: 'assistant', ...message } }],
  });

  const text = await withFetchReply(completion({ content: 'hi' }, 'stop'), () => provider.complete(textRequest));
  assert.deepEqual(text, { content: 'hi', toolCalls: [], decision: 'stop', report });
  const tools = await withFetchReply(completion({ content: 'hi' }, 'stop'), () => provider.complete(toolsRequest));
  assert.deepEqual(tools, { content: 'hi', toolCalls: [], decision: 'stop', report });

  const bare = await withFetchReply(completion({ content: 'hi' }, 'stop', {}), () => provider.complete(textRequest));
  assert.deepEqual(bare, { content: 'hi', toolCalls: [], decision: 'stop' });
  const bareTools = await withFetchReply(completion({ content: 'hi' }, 'stop', {}), () => provider.complete(toolsRequest));
  assert.equal(Object.hasOwn(bareTools, 'report'), false);

  const noContent = await withFetchReply(completion({ content: null }, 'stop'), () => rejectedWith(() => provider.complete(textRequest)));
  assert.equal(noContent.code, 'PROVIDER_REQUEST_FAILED');
  assert.match(noContent.message, /^The provider returned no usable completion content\.$/u);
  assert.deepEqual((noContent as { report?: unknown }).report, report);
  const truncated = await withFetchReply(completion({ content: 'cut off' }, 'length'), () => rejectedWith(() => provider.complete(toolsRequest)));
  assert.equal(truncated.code, 'PROVIDER_REQUEST_FAILED');
  assert.match(truncated.message, /^The provider returned a missing or unsupported completion finish reason\.$/u);
  assert.deepEqual((truncated as { report?: unknown }).report, report);
});

// ---------------------------------------------------------------------------------------------
// completeRequest and chat
// ---------------------------------------------------------------------------------------------

/** FIX-TEMP-CONFIG: a temporary configuration root with the request `report`, which requires the parameter `topic`. */
async function requestFixture(defaults: Record<string, unknown> | undefined): Promise<{ readonly root: string; readonly requests: string }> {
  const root = await mkdtemp(join(tmpdir(), 'llm-response-v2-request-'));
  const requests = join(root, 'requests');
  const request = join(requests, 'report');
  await mkdir(request, { recursive: true });
  await writeFile(join(root, 'config.json'), JSON.stringify({ requestsDirectory: requests }));
  if (defaults !== undefined) await writeFile(join(request, 'report.defaults.json'), JSON.stringify(defaults));
  await writeFile(join(request, 'report.prompt.md'), 'Write one sentence about $${topic}$$.');
  await writeFile(join(request, 'report.parameters.schema.json'), JSON.stringify({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    required: ['topic'],
    properties: { topic: { type: 'string' } },
  }));
  return { root, requests };
}

// SDLC-TEST-CASE: WI-0031-10000000_TC-COMPLETE-REQUEST-RUN
test('WI-0031-10000000_TC-COMPLETE-REQUEST-RUN completeRequest returns the run fields beside the provider result, one run ID per call, and failures still reject unchanged', async () => {
  const fixture = await requestFixture({ provider: 'fake', model: 'test/model', thinking: 'low' });
  try {
    const provider = new ScriptedProvider([{ result: reply('done', { usage: { inputTokens: 3 }, cost: { amount: 0.5, currency: 'USD' }, model: 'reported-model' }) }]);
    const results: Array<Record<string, any>> = [];
    await withEnvironment({ LLM_CONFIG: fixture.root }, async () => {
      for (let call = 0; call < 2; call += 1) {
        results.push(await completeRequest({ requestName: 'report', parameters: { topic: 'tides' }, configurationRoot: fixture.root, provider }) as unknown as Record<string, any>);
      }
    });
    assert.notEqual(results[0]!.runId, results[1]!.runId);
    for (const result of results) {
      assert.equal(result.content, 'done');
      assert.deepEqual(result.toolCalls, []);
      assert.equal(result.decision, 'stop');
      assert.ok(typeof result.runId === 'string' && result.runId.length > 0);
      assert.equal(result.provider, 'fake');
      assert.equal(result.model, 'reported-model');
      assert.ok(!Number.isNaN(Date.parse(result.startedAt)) && /^\d{4}-\d\d-\d\dT/u.test(result.startedAt));
      assert.ok(Number.isInteger(result.durationMs) && result.durationMs >= 0);
      assert.deepEqual(result.usage, { inputTokens: 3 });
      assert.deepEqual(result.cost, { amount: 0.5, currency: 'USD', source: 'reported' });
    }
    assert.equal(provider.calls.length, 2);

    const failure = await withEnvironment({ LLM_CONFIG: fixture.root }, () => rejectedWith(() => completeRequest({ requestName: 'report', parameters: {}, configurationRoot: fixture.root, provider })));
    assert.equal(failure.code, 'CONFIGURATION_INVALID');
    assert.match(failure.message, /topic/u);
    assert.equal(provider.calls.length, 2);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

// SDLC-TEST-CASE: WI-0031-10000000_TC-CHAT-TURN-RUN-IDS
test('WI-0031-10000000_TC-CHAT-TURN-RUN-IDS every chat turn, a blocked turn included, returns response/v2 with its own run ID', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
  let started: () => void = () => undefined;
  const providerCalled = new Promise<void>((resolveCalled) => { started = resolveCalled; });
  let calls = 0;
  const provider: LlmProvider = {
    async complete() {
      calls += 1;
      if (calls === 3) {
        started();
        await gate;
      }
      return reply('answer', { usage: { inputTokens: 1 }, cost: { amount: 0.25, currency: 'USD' } });
    },
  };
  const session = chatFactory.createSession({ request: ordinaryRequest({ task: 'Start the conversation.' }), provider });
  const first = await session.sendUserMessage('one');
  const second = await session.sendUserMessage('two');
  const active = session.sendUserMessage('three');
  await providerCalled;
  const blocked = await session.sendUserMessage('four');
  release();
  const third = await active;

  assert.equal(blocked.blocked, true);
  const turns = [first, second, blocked, third];
  for (const turn of turns) {
    assertV3(turn.response, 'a chat turn response');
    assert.ok(turn.response.runId.length > 0);
  }
  assert.equal(new Set(turns.map((turn) => turn.response.runId)).size, 4);
  const response = blocked.response as unknown as Record<string, unknown>;
  assert.equal(response.provider, null);
  assert.equal(response.model, null);
  assert.deepEqual(response.usage, {});
  assert.deepEqual(response.cost, UNKNOWN_COST);
  assert.equal(third.response.status, 'success');
});

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------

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

const MODEL_TEXT = 'model text';
const CLI_ENVELOPE = success({ result: MODEL_TEXT, ...ENVELOPE_REPORTING });

/** Run `operation` with the fake claude CLI, and a temporary HOME, LLM_CONFIG, request directory and chat session root. */
async function withCli<T>(operation: (log: string) => Promise<T>): Promise<T> {
  const fixture = await requestFixture(undefined);
  try {
    return await withFake([CLI_ENVELOPE], (_environment, log) => operation(log), {
      HOME: fixture.root,
      LLM_CONFIG: fixture.root,
      LLM_CHAT_SESSION_ROOT: join(fixture.root, 'chats'),
    });
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
}

const CLI_RUNS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['-p', ['-p', 'Say hello.']],
  ['-c', ['-c', 'Say hello.']],
  ['req', ['req', 'report', '--p-topic', 'tides']],
];

// SDLC-TEST-CASE: WI-0031-10000000_TC-CLI-FULL-OUTPUT
test('WI-0031-10000000_TC-CLI-FULL-OUTPUT --format=full of llm -p, llm -c and llm req prints response/v2 with the envelope\'s usage, cost and model', async () => {
  await withCli(async () => {
    for (const [label, args] of CLI_RUNS) {
      const output = await runCli([...args, '--format=full']);
      assert.equal(output.exitCode, 0, `${label}: ${output.stderr}`);
      const document = JSON.parse(output.stdout) as Record<string, any>;
      assertV3(document, `${label} output`);
      assert.equal(document.status, 'success');
      assert.ok(document.runId.length > 0);
      assert.deepEqual(document.usage, EXPECTED_CLAUDE_REPORT.usage, `${label} usage`);
      assert.deepEqual(document.cost, { amount: 0.0123, currency: 'USD', source: 'reported' }, `${label} cost`);
      assert.equal(document.model, 'claude-sonnet-test-1', `${label} model`);
    }
  });
});

// SDLC-TEST-CASE: WI-0031-10000000_TC-CLI-RAW-UNCHANGED
test('WI-0031-10000000_TC-CLI-RAW-UNCHANGED --format=raw prints only the model text and llm req failures keep their error object', async () => {
  await withCli(async (log) => {
    for (const [label, args] of CLI_RUNS) {
      const output = await runCli([...args, '--format=raw']);
      assert.equal(output.exitCode, 0, label);
      assert.equal(output.stdout, MODEL_TEXT, `${label} stdout`);
      assert.equal(output.stderr, '', `${label} stderr`);
    }
    const invocationsBefore = (await readFile(log, 'utf8')).split('\n').filter(Boolean).length;
    assert.equal(invocationsBefore, 3);
    const failed = await runCli(['req', 'report']);
    assert.equal(failed.stdout, '');
    assert.equal(failed.exitCode, 1);
    const error = JSON.parse(failed.stderr) as Record<string, any>;
    assert.equal(error.status, 'configuration_error');
    assert.equal(error.errors.length, 1);
    assert.equal(error.errors[0].code, 'CONFIGURATION_INVALID');
    assert.equal(error.errors[0].phase, 'configuration');
    assert.match(error.errors[0].message, /topic/u);
    for (const field of RUN_FIELDS) assert.equal(Object.hasOwn(error, field), false, `the error object must not carry ${field}`);
    assert.equal((await readFile(log, 'utf8')).split('\n').filter(Boolean).length, invocationsBefore, 'the failing req must not invoke claude');
  });
});

// ---------------------------------------------------------------------------------------------
// Documentation
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0031-10000000_TC-DOCUMENTATION
test('WI-0031-10000000_TC-DOCUMENTATION README.md, SKILL.md, the completeRequest passage of requests/README.md and llm --help describe response/v2', async () => {
  const [reference, skill, requestsReadme] = await Promise.all(['docs/requests-and-responses.md', 'SKILL.md', 'requests/README.md'].map((path) => readFile(join(repositoryRoot, path), 'utf8')));
  assert.ok(reference!.includes('schemas/response/v2/response.schema.json'));
  for (const term of [...RUN_FIELDS, 'reported', 'unknown', 'total_cost_usd', 'price table']) assert.ok(reference!.includes(term), `docs/requests-and-responses.md must mention ${term}`);
  const skillLines = skill!.split('\n').map((line) => line.trim());
  assert.ok(skillLines.includes(`"schema": "${V3_ID}",`), 'the SKILL.md response example must name response/v3');
  assert.equal(skillLines.includes(`"schema": "${V1_ID}",`), false, 'SKILL.md must not keep a response/v1 example');
  const referenceLines = reference!.split('\n').map((line) => line.trim());
  assert.equal(referenceLines.includes(`"schema": "${V1_ID}",`), false, 'docs/requests-and-responses.md must not keep a response/v1 example');
  const library = skill!.slice(skill!.indexOf('Node.js library usage'));
  const entry = library.replace(/\s+/gu, ' ').match(/`completeRequest[^`]*`[^.]*\./u);
  assert.ok(entry && entry[0].includes('runId'), 'the completeRequest entry of the public exports list must name runId');
  assert.ok(reference!.includes('response/v2') && reference!.includes('runId'));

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
  assert.equal(help.includes('response/v1'), false);

  assert.equal(requestsReadme!.split('\n').some((line) => line.includes('completeRequest(options: CompleteRequestOptions): Promise<ProviderCompletionResponse>')), false);
  const start = requestsReadme!.indexOf('completeRequest');
  assert.ok(start >= 0 && requestsReadme!.includes('runId'));
});
