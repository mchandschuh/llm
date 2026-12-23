// The outcome of a call (WI-0063): the first of four rules that applies decides the `outcome` of `call-ended`. Every
// case is provider-free: scripted providers (llm/testing) and in-memory run stores.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { LlmFailure } from '../src/errors.js';
import { complete, REQUEST_SCHEMA } from '../src/index.js';
import type { CallEvent, RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import { createScriptedProvider } from '../src/testing.js';
import type { ScriptedResponse } from '../src/testing.js';
import type { LlmRequest } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_PATH = 'schemas/call-event/v1/call-event.schema.json';

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, any>;

const readText = (path: string): Promise<string> => readFile(join(repositoryRoot, path), 'utf8');
const readSchema = async (): Promise<Json> => JSON.parse(await readText(SCHEMA_PATH)) as Json;

/** FIX-RECORDING-STORE: an in-memory run store, so that no call writes into the user's HOME. */
class RecordingStore implements RunStore {
  private readonly records: RunRecord[] = [];

  async append(record: RunRecord): Promise<void> {
    this.records.push(structuredClone(record));
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((record) => record.runId === runId);
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    for (const record of this.records) yield { record };
  }

  async appendSignal(): Promise<void> {}
}

function request(overrides: Json = {}): LlmRequest {
  return { schema: REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.', provider: 'fake', model: 'test/model', ...overrides } as unknown as LlmRequest;
}

const LOOKUP = { name: 'lookup', description: 'Look a record up.', inputSchema: JSON.stringify({ type: 'object' }) };
const TOOL_CALL: ScriptedResponse = { decision: 'continue', toolCalls: [[{ id: 'c1', name: 'lookup', arguments: {} }]] };

function toolRequest(overrides: Json = {}): LlmRequest {
  return request({ toolOptions: { tools: [LOOKUP], autoInvoke: false, maxRounds: 3, maxCalls: 4 }, ...overrides });
}

/** The two paths of `complete`: without and with tool options. */
const PATHS = [
  { path: 'ordinary', build: request },
  { path: 'tool-capable', build: toolRequest },
] as const;

/** An error that leaves it unknown whether the provider performed the attempt. */
const lost = (): Error => new Error('lost');
/** An error that llm is not in doubt about. */
const refused = (): Error => new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'refused');

/**
 * One `complete` with a provider that answers its n-th request with the n-th step, by throwing it when it is an error,
 * and repeats the last step after that. With `abortAtAttempt`, FIX-ABORTING-OBSERVER aborts the signal of the call when
 * it receives the `attempt-started` of that attempt. Every event validates against call-event/v1.
 */
async function call(input: LlmRequest, steps: readonly (Error | ScriptedResponse)[], abortAtAttempt?: number) {
  let next = 0;
  const provider = createScriptedProvider(() => {
    const step = steps[Math.min(next, steps.length - 1)]!;
    next += 1;
    if (step instanceof Error) throw step;
    return step;
  });
  const controller = new AbortController();
  const events: CallEvent[] = [];
  const response = await complete(input, {
    provider,
    runStore: new RecordingStore(),
    signal: controller.signal,
    observer: (event) => {
      events.push(structuredClone(event));
      if (event.type === 'attempt-started' && event.attempt === abortAtAttempt) controller.abort();
    },
  });

  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(await readSchema());
  for (const event of events) assert.equal(validate(event), true, `${JSON.stringify(event)}: ${JSON.stringify(validate.errors)}`);

  const endings = events.flatMap((event) => (event.type === 'call-ended' ? [event] : []));
  assert.equal(endings.length, 1, `one call-ended: ${JSON.stringify(events.map((event) => event.type))}`);
  return {
    status: response.status,
    requests: provider.requests.length,
    results: events.flatMap((event) => (event.type === 'attempt-ended' ? [event.result] : [])),
    ended: endings[0]!,
  };
}

// ---------------------------------------------------------------------------------------------
// WI-0063_REQ_001: the first rule that applies decides the outcome
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0063-10000000_TC-LOST-THEN-FAILED
test('WI-0063-10000000_TC-LOST-THEN-FAILED a lost attempt followed by a failed retry, or by an answer the call does not succeed with, ends the call as unknown', async () => {
  for (const { path, build } of PATHS) {
    const failed = await call(build({ maxFailedAttempts: 2 }), [lost(), refused()]);
    assert.equal(failed.status, 'attempts_exhausted', path);
    assert.equal(failed.requests, 2, path);
    assert.deepEqual(failed.results, ['unknown', 'failed'], path);
    assert.equal(failed.ended.outcome, 'unknown', path);

    const invalid = await call(
      build({ maxFailedAttempts: 2, maxIterations: 1, outputSchema: { type: 'object', required: ['answer'] } }),
      [lost(), { content: '{}' }],
    );
    assert.equal(invalid.status, 'output_invalid', path);
    assert.equal(invalid.requests, 2, path);
    assert.deepEqual(invalid.results, ['unknown', 'answered'], path);
    assert.equal(invalid.ended.outcome, 'unknown', path);
  }
});

// SDLC-TEST-CASE: WI-0063-10000000_TC-LOST-THEN-ABORTED
test('WI-0063-10000000_TC-LOST-THEN-ABORTED a lost attempt followed by a retry that is never handed over ends the call as unknown', async () => {
  for (const { path, build } of PATHS) {
    const aborted = await call(build({ maxFailedAttempts: 3 }), [lost()], 2);
    assert.equal(aborted.requests, 1, path);
    assert.equal(aborted.status, 'cancelled', path);
    assert.deepEqual(aborted.results, ['unknown', 'failed'], path);
    assert.equal(aborted.ended.outcome, 'unknown', path);
  }
});

// SDLC-TEST-CASE: WI-0063-10000000_TC-TOOL-CALLS-PENDING
test('WI-0063-10000000_TC-TOOL-CALLS-PENDING a complete that returns tool_calls_pending succeeded, also after a lost attempt', async () => {
  const pending = await call(toolRequest(), [TOOL_CALL]);
  assert.equal(pending.status, 'tool_calls_pending');
  assert.equal(pending.ended.outcome, 'succeeded');
  assert.equal(pending.ended.status, 'tool_calls_pending');
  assert.deepEqual(pending.ended.errorCodes, []);

  const retried = await call(toolRequest({ maxFailedAttempts: 2 }), [lost(), TOOL_CALL]);
  assert.equal(retried.status, 'tool_calls_pending');
  assert.deepEqual(retried.results, ['unknown', 'answered']);
  assert.equal(retried.ended.outcome, 'succeeded');
});

// SDLC-TEST-CASE: WI-0063-10000000_TC-FAILED-NEVER-UNKNOWN
test('WI-0063-10000000_TC-FAILED-NEVER-UNKNOWN attempts with the result failed never make the outcome unknown', async () => {
  for (const { path, build } of PATHS) {
    const failed = await call(build({ maxFailedAttempts: 2 }), [refused()]);
    assert.equal(failed.status, 'attempts_exhausted', path);
    assert.equal(failed.requests, 2, path);
    assert.deepEqual(failed.results, ['failed', 'failed'], path);
    assert.equal(failed.ended.outcome, 'failed', path);

    const aborted = await call(build({ maxFailedAttempts: 3 }), [refused()], 2);
    assert.equal(aborted.status, 'cancelled', path);
    assert.equal(aborted.requests, 1, path);
    assert.deepEqual(aborted.results, ['failed', 'failed'], path);
    assert.equal(aborted.ended.outcome, 'cancelled', path);
  }
});

// ---------------------------------------------------------------------------------------------
// WI-0063_REQ_002 and REQ_003: the schema and the documentation state the rule
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0063-10000000_TC-SCHEMA-DESCRIPTIONS
test('WI-0063-10000000_TC-SCHEMA-DESCRIPTIONS call-event/v1 describes the rule and keeps its result and outcome values', async () => {
  const schema = await readSchema();
  const outcome = schema.$defs.CallEnded.properties.outcome as Json;
  const result = schema.$defs.AttemptEnded.properties.result as Json;
  assert.ok((outcome.description as string).includes('`success` or `tool_calls_pending`'), outcome.description);
  assert.ok((outcome.description as string).includes('any attempt'), outcome.description);
  assert.equal((outcome.description as string).includes('last attempt'), false, outcome.description);
  assert.ok((result.description as string).includes('does not say whether a request was sent'), result.description);
  assert.deepEqual(result.enum, ['answered', 'failed', 'unknown']);
  assert.deepEqual(outcome.enum, ['succeeded', 'failed', 'cancelled', 'unknown']);
});

// SDLC-TEST-CASE: WI-0063-10000000_TC-DOCUMENTATION
test('WI-0063-10000000_TC-DOCUMENTATION README.md and SKILL.md state the rule, and README.md the rule at tag 0.6.0', async () => {
  const collapsed = async (path: string): Promise<string> => (await readText(path)).replace(/\s+/g, ' ');
  const readme = await collapsed('README.md');
  const skill = await collapsed('SKILL.md');
  for (const [name, text] of [['README.md', readme], ['SKILL.md', skill]] as const) {
    for (const phrase of ['`success` or `tool_calls_pending`', 'any attempt', 'does not say that every attempt was answered', 'does not say whether a request was sent']) {
      assert.ok(text.includes(phrase), `${name} contains ${phrase}`);
    }
    assert.equal(text.includes('when the last attempt is `unknown`'), false, `${name} states the earlier rule`);
  }
  assert.equal(readme.includes('is therefore `failed`'), false);
  assert.equal(skill.includes('(a `tool_calls_pending` response included)'), false);
  assert.ok(readme.includes('At tag `0.6.0` the earlier rule applies: the last attempt decides, and `tool_calls_pending` is `failed`.'));
});
