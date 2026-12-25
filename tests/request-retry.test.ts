// Opt-in retry and schema correction of named requests (WI-0069). Every case is provider-free: scripted providers
// (llm/testing), in-memory run stores, temporary request bundles and budgets, and the fake claude CLI for the command line.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { LlmFailure } from '../src/errors.js';
import { RunStoreFactory, variantDigest, type CallEvent, type RunRecord, type RunStore, type RunStoreEntry, type Signal, type VariantInputs } from '../src/index.js';
import { completeRequest } from '../src/request.js';
import { createScriptedProvider, type ScriptedProvider, type ScriptedResponse } from '../src/testing.js';
import type { CompleteRequestOptions, CompleteRequestResult } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const VARIANTS_V2_ID = 'https://schemas.handschuh.dev/llm/request-variants/v2';
const VARIANTS_V3_ID = 'https://schemas.handschuh.dev/llm/request-variants/v3';
const V1_ID = 'https://schemas.handschuh.dev/llm/variant/v1';
const V3_ID = 'https://schemas.handschuh.dev/llm/variant/v3';
const V4_ID = 'https://schemas.handschuh.dev/llm/variant/v4';
const LIMIT_NAMES = ['maxCorrectionRounds', 'maxProviderRetries'] as const;

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, any>;

/** Bundle name to its files; a string is written as is, anything else as JSON. A name with a slash is a path below the bundle. */
type Bundles = Readonly<Record<string, Readonly<Record<string, string | object>>>>;

interface Fixture {
  readonly root: string;
  readonly requests: string;
  /** The log of the fake claude CLI: one line per invocation. */
  readonly log: string;
  /** The replies of the fake claude CLI, one per invocation, the last repeated. */
  readonly responses: (replies: readonly object[]) => Promise<void>;
  /** Add the top-level members of the user configuration beside `requestsDirectory`. */
  readonly configure: (members: object) => Promise<void>;
}

/**
 * FIX-REQUEST-BUNDLE, FIX-CLI, FIX-FAKE-CLAUDE and FIX-BUDGET-CONFIG: bundles in a temporary request directory selected
 * through a config.json in a temporary LLM_CONFIG and HOME, with the fake claude CLI and a temporary run store. The
 * environment is restored and the directory removed, also when the operation fails.
 */
async function withBundles<T>(bundles: Bundles, operation: (fixture: Fixture) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-request-retry-'));
  const requests = join(root, 'requests');
  const log = join(root, 'invocations.jsonl');
  const responsesPath = join(root, 'responses.json');
  const overrides: Record<string, string> = {
    LLM_CONFIG: root,
    HOME: root,
    LLM_CLAUDE_EXECUTABLE: FAKE,
    FAKE_CLAUDE_RESPONSES: responsesPath,
    FAKE_CLAUDE_LOG: log,
    LLM_RUN_STORE: 'jsonl',
    LLM_RUN_STORE_ROOT: join(root, 'runs'),
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  try {
    for (const [name, files] of Object.entries(bundles)) {
      await mkdir(join(requests, name), { recursive: true });
      for (const [suffix, content] of Object.entries(files)) {
        const path = join(requests, name, `${name}.${suffix}`);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
      }
    }
    const configure = (members: object) => writeFile(join(root, 'config.json'), JSON.stringify({ requestsDirectory: requests, ...members }));
    await configure({});
    await writeFile(responsesPath, '[]');
    Object.assign(process.env, overrides);
    return await operation({ root, requests, log, configure, responses: (replies) => writeFile(responsesPath, JSON.stringify(replies)) });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

/** FIX-RECORDING-STORE: an in-memory run store that keeps records and signals. */
class RecordingStore implements RunStore {
  readonly records: RunRecord[] = [];
  readonly signals: Signal[] = [];

  async append(record: RunRecord): Promise<void> {
    this.records.push(structuredClone(record));
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((record) => record.runId === runId);
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    for (const record of this.records) yield { record };
  }

  async appendSignal(signal: Signal): Promise<void> {
    this.signals.push(structuredClone(signal));
  }

  /** The values of the `llm.schema_valid` signals. */
  schemaValidSignals(): unknown[] {
    return this.signals.filter((signal) => signal.metric === 'llm.schema_valid').map((signal) => signal.value);
  }
}

type Step = ScriptedResponse | Error | (() => ScriptedResponse);

/** FIX-SCRIPTED-PROVIDER: answers its n-th request with the n-th step, throwing an error step, and repeats the last one. */
function scripted(...steps: readonly Step[]): ScriptedProvider {
  let next = 0;
  return createScriptedProvider(() => {
    const step = steps[Math.min(next, steps.length - 1)]!;
    next += 1;
    if (step instanceof Error) throw step;
    return typeof step === 'function' ? step() : step;
  });
}

interface Called {
  readonly result?: CompleteRequestResult;
  readonly error?: unknown;
  readonly store: RecordingStore;
  readonly events: CallEvent[];
  readonly requests: ScriptedProvider['requests'];
  /** The one record of the call. */
  readonly record: RunRecord;
}

/** One `completeRequest` call with its own store and observer; it appends exactly one record unless the store is shared. */
async function call(provider: ScriptedProvider, options: Partial<CompleteRequestOptions> & { readonly requestName: string }, store = new RecordingStore()): Promise<Called> {
  const events: CallEvent[] = [];
  const before = store.records.length;
  let result: CompleteRequestResult | undefined;
  let error: unknown;
  try {
    result = await completeRequest({ provider, runStore: store, observer: (event) => { events.push(structuredClone(event)); }, ...options });
  } catch (caught) {
    error = caught;
  }
  assert.equal(store.records.length, before + 1, `one record of the call: ${String(error)}`);
  return { ...(result === undefined ? {} : { result }), ...(error === undefined ? {} : { error }), store, events, requests: provider.requests, record: store.records.at(-1)! };
}

function failure(error: unknown, code: string, phase?: string): LlmFailure {
  assert.ok(error instanceof LlmFailure, `an LlmFailure, not ${String(error)}`);
  assert.equal(error.code, code, error.message);
  if (phase !== undefined) assert.equal(error.phase, phase);
  return error;
}

const attemptEvents = (events: readonly CallEvent[], type: 'attempt-started' | 'attempt-ended') => events.filter((event) => event.type === type);

function callEnded(events: readonly CallEvent[]) {
  const ended = events.flatMap((event) => (event.type === 'call-ended' ? [event] : []));
  assert.equal(ended.length, 1);
  return ended[0]!;
}

async function compiled(path: string): Promise<{ readonly schema: Json; readonly validate: ValidateFunction }> {
  const schema = JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Json;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return { schema, validate: ajv.compile(schema) };
}

/** Run `llm` with the given arguments and capture what it prints. */
async function run(args: readonly string[]): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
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

/** The document `llm req <args> --dry-run` prints, after it exited 0 with nothing on stderr. */
async function dryRun(...args: readonly string[]): Promise<Json> {
  const output = await run(['req', ...args, '--dry-run']);
  assert.equal(output.stderr, '');
  assert.equal(output.exitCode, 0, output.stdout);
  return JSON.parse(output.stdout) as Json;
}

/** The variant inputs a printed document holds: everything but its schema, digest and name. */
function printedInputs(document: Json): VariantInputs {
  const { schema: _schema, digest: _digest, name: _name, ...inputs } = document;
  return inputs as unknown as VariantInputs;
}

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');

const OUTPUT_SCHEMA = { type: 'object', additionalProperties: false, required: ['verdict'], properties: { verdict: { type: 'string' } } };
const VALID = '{"verdict":"ok"}';
const INVALID = '{"verdict":1}';

/** A bundle with an output schema, and the given members of its defaults.json. */
const judged = (defaults?: Json): Record<string, string | object> => ({
  'prompt.md': 'Judge the thing.',
  'outputSchema.json': OUTPUT_SCHEMA,
  ...(defaults === undefined ? {} : { 'defaults.json': defaults }),
});

const variantsV3 = (variants: Json): object => ({ schema: VARIANTS_V3_ID, default: Object.keys(variants)[0], variants, policy: { type: 'fixed' } });

// ---------------------------------------------------------------------------------------------
// WI-0069_REQ_001: the limits and where they are set
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0069-10000000_TC-LIMIT-SOURCES
test('WI-0069-10000000_TC-LIMIT-SOURCES each limit is read from defaults.json, the variant and the caller, the later one winning', async () => {
  for (const name of LIMIT_NAMES) {
    const bundle = { ...judged({ [name]: 1 }), 'variants.json': variantsV3({ plain: {}, more: { limits: { [name]: 2 } } }) };
    await withBundles({ judge: bundle }, async ({ requests: requestsDirectory }) => {
      const step: Step = name === 'maxCorrectionRounds' ? { content: INVALID } : new Error('unreachable');
      const ask = (options: Partial<CompleteRequestOptions>) => call(scripted(step), { requestName: 'judge', requestsDirectory, ...options });

      assert.equal((await ask({ variant: 'plain' })).requests.length, 2, `${name}: defaults.json`);
      assert.equal((await ask({ variant: 'more' })).requests.length, 3, `${name}: the variant`);
      const none = await ask({ variant: 'more', settings: { [name]: 0 } });
      assert.equal(none.requests.length, 1, `${name}: the caller`);
      if (name === 'maxCorrectionRounds') assert.equal(none.result?.content, INVALID);
      else assert.equal(none.error, step);
    });
  }
});

// SDLC-TEST-CASE: WI-0069-10000000_TC-INVALID-LIMITS
test('WI-0069-10000000_TC-INVALID-LIMITS a limit that is not an integer from 0 through 10 fails the call before the provider', async () => {
  const values = [-1, 11, 1.5, '2'];
  const cases = LIMIT_NAMES.flatMap((name) => values.map((value, index) => ({ name, value, bundle: `${name.toLowerCase()}-${index}` })));
  const bundles: Record<string, Record<string, string | object>> = Object.fromEntries(cases.map(({ name, value, bundle }) => [bundle, judged({ [name]: value })]));
  bundles.plain = judged();
  bundles.old = {
    ...judged(),
    'variants.json': { schema: VARIANTS_V2_ID, default: 'base', variants: { base: { limits: { maxCorrectionRounds: 1 } } }, policy: { type: 'fixed' } },
  };
  await withBundles(bundles, async ({ requests: requestsDirectory }) => {
    let calls = 0;
    const refused = async (options: Partial<CompleteRequestOptions> & { readonly requestName: string }, label: string) => {
      const made = await call(scripted({ content: VALID }), { requestsDirectory, ...options });
      failure(made.error, 'CONFIGURATION_INVALID');
      assert.equal(made.requests.length, 0, label);
      calls += 1;
    };
    for (const { name, value, bundle } of cases) {
      await refused({ requestName: bundle }, `${name} ${JSON.stringify(value)} in defaults.json`);
      await refused({ requestName: 'plain', settings: { [name]: value as number } }, `${name} ${JSON.stringify(value)} in settings`);
    }
    await refused({ requestName: 'old' }, 'a request-variants/v2 file');
    assert.equal(calls, 17);
  });
});

// SDLC-TEST-CASE: WI-0069-10000000_TC-VARIANTS-V3-SCHEMA
test('WI-0069-10000000_TC-VARIANTS-V3-SCHEMA request-variants/v3 allows the two limits and stays closed', async () => {
  const { schema, validate } = await compiled('schemas/request-variants/v3/request-variants.schema.json');
  assert.equal(schema.$id, VARIANTS_V3_ID);

  const examples = schema.examples as Json[];
  for (const example of examples) assert.equal(validate(example), true, JSON.stringify(validate.errors));
  assert.ok(examples.some((example) => Object.values(example.variants as Record<string, Json>).some((variant) =>
    variant.limits?.maxProviderRetries !== undefined && variant.limits?.maxCorrectionRounds !== undefined)), 'an example sets both limits in a variant');

  const negatives = schema['x-negativeExamples'] as Array<{ name: string; data: Json }>;
  for (const negative of negatives) assert.equal(validate(negative.data), false, negative.name);
  const limitsOf = (data: Json): Json[] => Object.values((data.variants ?? {}) as Record<string, Json>).map((variant) => (variant.limits ?? {}) as Json);
  const known = ['maxFailedAttempts', 'maxIterations', 'maxToolRounds', 'maxToolCalls', ...LIMIT_NAMES];
  assert.ok(negatives.some(({ data }) => limitsOf(data).some((limits) => LIMIT_NAMES.some((name) => limits[name] === 11))), 'a limit of 11');
  assert.ok(negatives.some(({ data }) => limitsOf(data).some((limits) => LIMIT_NAMES.some((name) => limits[name] === -1))), 'a limit of -1');
  assert.ok(negatives.some(({ data }) => limitsOf(data).some((limits) => Object.keys(limits).some((key) => !known.includes(key)))), 'an undefined limits member');
  assert.ok(negatives.some(({ data }) => data.policy === undefined), 'a file without policy');
  assert.ok(negatives.some(({ data }) => data.schema === VARIANTS_V2_ID), 'the v2 identifier');
});

// ---------------------------------------------------------------------------------------------
// WI-0069_REQ_002 and WI-0069_REQ_003: the attempts, their record and their events
// ---------------------------------------------------------------------------------------------

const FIRST_USAGE = { usage: { inputTokens: 10, outputTokens: 5 }, cost: { amount: 0.25, currency: 'USD' } };
const SECOND_USAGE = { usage: { inputTokens: 20, outputTokens: 7 }, cost: { amount: 0.25, currency: 'USD' } };

// SDLC-TEST-CASE: WI-0069-10000000_TC-CORRECTION-THEN-VALID
test('WI-0069-10000000_TC-CORRECTION-THEN-VALID an invalid answer is sent back and the valid answer ends one successful run', async () => {
  await withBundles({ judge: judged({ maxCorrectionRounds: 1 }) }, async ({ requests: requestsDirectory }) => {
    const made = await call(scripted({ content: INVALID, ...FIRST_USAGE }, { content: VALID, ...SECOND_USAGE }), { requestName: 'judge', requestsDirectory });

    assert.equal(made.result?.content, VALID);
    assert.equal(made.requests.length, 2);
    const [first, second] = made.requests.map((request) => request.llmPrompt) as [string, string];
    assert.notEqual(second, first);
    assert.ok(second.includes(JSON.stringify(INVALID)), second);
    assert.ok(second.includes('/verdict'), second);
    assert.ok(!first.includes('/verdict'), first);

    const { record } = made;
    assert.equal(made.store.records.length, 1);
    assert.equal(record.status, 'success');
    assert.equal(record.attempts, 2);
    assert.equal(record.failedAttempts, 0);
    assert.equal(record.correctionRetries, 1);
    assert.equal(record.schemaValid, true);
    assert.deepEqual(record.errorCodes, []);
    assert.equal(record.usage.inputTokens, 30);
    assert.equal(record.usage.outputTokens, 12);
    assert.deepEqual(record.cost, { amount: 0.5, currency: 'USD', source: 'reported' });
    assert.equal(made.result?.runId, record.runId);
    assert.deepEqual(made.result?.usage, record.usage);
    assert.deepEqual(made.result?.cost, record.cost);
    assert.deepEqual(made.store.schemaValidSignals(), [1]);

    assert.deepEqual(made.events.map((event) => event.type), ['call-started', 'attempt-started', 'attempt-ended', 'attempt-started', 'attempt-ended', 'call-ended']);
    assert.deepEqual(attemptEvents(made.events, 'attempt-started').map((event) => (event as { attempt: number }).attempt), [1, 2]);
    assert.deepEqual(attemptEvents(made.events, 'attempt-ended').map((event) => [(event as { attempt: number }).attempt, (event as { result: string }).result]), [[1, 'answered'], [2, 'answered']]);
    const ended = callEnded(made.events);
    assert.equal(ended.outcome, 'succeeded');
    assert.equal(ended.status, 'success');
    assert.equal(ended.attempts, 2);
  });
});

// SDLC-TEST-CASE: WI-0069-10000000_TC-CORRECTION-EXHAUSTED
test('WI-0069-10000000_TC-CORRECTION-EXHAUSTED only invalid answers reject with the output code after exactly the configured rounds', async () => {
  const scripts = [
    { answers: ['{"verdict":1}', '{"verdict":2}', '{"verdict":3}'], code: 'OUTPUT_SCHEMA_VALIDATION_FAILED', phase: 'output-validation' },
    { answers: ['first answer', 'second answer', 'third answer'], code: 'OUTPUT_JSON_INVALID', phase: 'output-parsing' },
  ];
  await withBundles({ judge: judged({ maxCorrectionRounds: 2 }) }, async ({ requests: requestsDirectory }) => {
    for (const { answers, code, phase } of scripts) {
      const made = await call(scripted(...answers.map((content) => ({ content }))), { requestName: 'judge', requestsDirectory });
      failure(made.error, code, phase);
      assert.equal(made.requests.length, 3, code);
      assert.ok(made.requests[2]!.llmPrompt.includes(JSON.stringify(answers[1])), `${code}: the second answer is sent back`);
      assert.ok(!made.requests[2]!.llmPrompt.includes(JSON.stringify(answers[0])), `${code}: the first answer is not`);

      const { record } = made;
      assert.equal(record.status, 'output_invalid');
      assert.equal(record.attempts, 3);
      assert.equal(record.failedAttempts, 0);
      assert.equal(record.correctionRetries, 2);
      assert.equal(record.schemaValid, false);
      assert.deepEqual(record.errorCodes, [code]);
      assert.deepEqual(made.store.schemaValidSignals(), [0]);
      assert.equal(callEnded(made.events).status, 'output_invalid');
      assert.equal(callEnded(made.events).attempts, 3);
    }
  });
});

// SDLC-TEST-CASE: WI-0069-10000000_TC-PROVIDER-RETRY
test('WI-0069-10000000_TC-PROVIDER-RETRY a provider attempt that fails is retried, and used-up retries reject with ATTEMPTS_EXHAUSTED', async () => {
  await withBundles({ judge: judged({ maxProviderRetries: 2 }) }, async ({ requests: requestsDirectory }) => {
    const recovered = await call(scripted(new Error('one'), new Error('two'), { content: VALID }), { requestName: 'judge', requestsDirectory });
    assert.equal(recovered.result?.content, VALID);
    assert.equal(recovered.requests.length, 3);
    assert.equal(new Set(recovered.requests.map((request) => request.llmPrompt)).size, 1);
    assert.equal(recovered.record.status, 'success');
    assert.equal(recovered.record.attempts, 3);
    assert.equal(recovered.record.failedAttempts, 2);

    const thrown = [new Error('one'), new Error('two'), new Error('three'), new Error('four')];
    const made = await call(scripted(...thrown), { requestName: 'judge', requestsDirectory });
    assert.equal(failure(made.error, 'ATTEMPTS_EXHAUSTED', 'retry').cause, thrown[2]);
    assert.equal(made.requests.length, 3);
    const { record } = made;
    assert.equal(record.status, 'attempts_exhausted');
    assert.equal(record.attempts, 3);
    assert.equal(record.failedAttempts, 3);
    assert.equal(record.correctionRetries, 0);
    assert.equal(record.schemaValid, null);
    assert.deepEqual(record.errorCodes, ['ATTEMPTS_EXHAUSTED']);
    assert.deepEqual(made.store.schemaValidSignals(), []);
    assert.equal(attemptEvents(made.events, 'attempt-started').length, 3);
    assert.equal(attemptEvents(made.events, 'attempt-ended').length, 3);
    assert.equal(callEnded(made.events).status, 'attempts_exhausted');
    assert.equal(callEnded(made.events).attempts, 3);
  });
});

// SDLC-TEST-CASE: WI-0069-10000000_TC-SEPARATE-COUNTS
test('WI-0069-10000000_TC-SEPARATE-COUNTS the two limits count separately, and an answer without an output schema or with tool calls is not sent back', async () => {
  const toolCall: ScriptedResponse = { content: null, decision: 'continue', toolCalls: [[{ id: 'c1', name: 'lookup', arguments: {} }]] };
  await withBundles({
    both: judged({ maxProviderRetries: 1, maxCorrectionRounds: 1 }),
    rounds: judged({ maxCorrectionRounds: 1 }),
    free: { 'prompt.md': 'Say anything.', 'defaults.json': { maxCorrectionRounds: 2 } },
    tools: judged({ maxCorrectionRounds: 2 }),
  }, async ({ requests: requestsDirectory }) => {
    const mixed = await call(scripted(new Error('lost'), { content: INVALID }, { content: VALID }), { requestName: 'both', requestsDirectory });
    assert.equal(mixed.result?.content, VALID);
    assert.equal(mixed.requests.length, 3);
    assert.equal(mixed.record.correctionRetries, 1);

    const free = await call(scripted({ content: 'anything' }), { requestName: 'free', requestsDirectory });
    assert.equal(free.result?.content, 'anything');
    assert.equal(free.requests.length, 1);

    const tools = await call(scripted(toolCall), { requestName: 'tools', requestsDirectory });
    assert.deepEqual(tools.result?.toolCalls, toolCall.toolCalls);
    assert.equal(tools.result?.decision, 'continue');
    assert.equal(tools.requests.length, 1);

    // A retry of a correction request sends that request again and is not a second correction round.
    const retried = await call(scripted({ content: INVALID }, new Error('lost'), { content: VALID }), { requestName: 'both', requestsDirectory });
    assert.equal(retried.requests.length, 3);
    assert.equal(retried.requests[2]!.llmPrompt, retried.requests[1]!.llmPrompt);
    assert.notEqual(retried.requests[1]!.llmPrompt, retried.requests[0]!.llmPrompt);
    assert.equal(retried.record.attempts, 3);
    assert.equal(retried.record.failedAttempts, 1);
    assert.equal(retried.record.correctionRetries, 1);

    // A rejection for another reason than a used-up limit still counts every attempt.
    const error = new Error('gone');
    const rejected = await call(scripted({ content: INVALID }, error), { requestName: 'rounds', requestsDirectory });
    assert.equal(rejected.error, error);
    assert.equal(rejected.requests.length, 2);
    assert.equal(rejected.record.status, 'provider_error');
    assert.equal(rejected.record.attempts, 2);
    assert.equal(rejected.record.failedAttempts, 1);
    assert.equal(rejected.record.correctionRetries, 1);
    assert.equal(rejected.record.schemaValid, null);
    assert.deepEqual(rejected.store.schemaValidSignals(), []);
  });
});

// SDLC-TEST-CASE: WI-0069-10000000_TC-ABORT-STOPS-ATTEMPTS
test('WI-0069-10000000_TC-ABORT-STOPS-ATTEMPTS an aborted signal stops the retries and the correction rounds', async () => {
  await withBundles({
    retries: judged({ maxProviderRetries: 2 }),
    rounds: judged({ maxCorrectionRounds: 2 }),
  }, async ({ requests: requestsDirectory }) => {
    const aborted = async (requestName: string, then: (abort: () => void) => Step) => {
      const controller = new AbortController();
      const made = await call(scripted(then(() => controller.abort())), { requestName, requestsDirectory, signal: controller.signal });
      failure(made.error, 'CANCELLED', 'cancellation');
      assert.equal(made.requests.length, 1, requestName);
      assert.equal(made.record.status, 'cancelled', requestName);
      assert.equal(made.record.attempts, 1, requestName);
      assert.equal(made.record.schemaValid, null, requestName);
      assert.deepEqual(made.record.errorCodes, ['CANCELLED'], requestName);
    };
    await aborted('retries', (abort) => () => {
      abort();
      throw new Error('aborted');
    });
    await aborted('rounds', (abort) => () => {
      abort();
      return { content: INVALID };
    });

    // A signal that aborts while the observer holds the next attempt-started: that attempt is never handed over.
    const controller = new AbortController();
    const provider = scripted(new Error('lost'));
    const made = await call(provider, {
      requestName: 'retries',
      requestsDirectory,
      signal: controller.signal,
      observer: (event) => { if (event.type === 'attempt-started' && event.attempt === 2) controller.abort(); },
    });
    failure(made.error, 'CANCELLED', 'cancellation');
    assert.equal(made.requests.length, 1);
    assert.equal(made.record.attempts, 1);
  });
});

// SDLC-TEST-CASE: WI-0069-10000000_TC-BUDGETS-EVERY-ATTEMPT
test('WI-0069-10000000_TC-BUDGETS-EVERY-ATTEMPT every attempt carries the allowance of the call, and the record carries the cost of all attempts', async () => {
  await withBundles({
    judge: judged({ maxCorrectionRounds: 1 }),
    both: judged({ maxProviderRetries: 2, maxCorrectionRounds: 2 }),
  }, async ({ requests: requestsDirectory, configure }) => {
    await configure({ budgets: { spend: { period: '1d', maxCostUsd: 1 } } });
    const store = new RecordingStore();
    const first = await call(scripted({ content: INVALID, ...FIRST_USAGE }, { content: VALID, ...SECOND_USAGE }), { requestName: 'judge', requestsDirectory }, store);
    assert.deepEqual(first.requests.map((request) => request.remainingBudget?.costUsd), [1, 1]);
    assert.deepEqual(first.requests[1]!.remainingBudget, first.requests[0]!.remainingBudget);
    assert.equal(first.requests[1]!.maxCallCostUsd, first.requests[0]!.maxCallCostUsd);
    const next = await call(scripted({ content: VALID, ...FIRST_USAGE }), { requestName: 'judge', requestsDirectory }, store);
    assert.equal(next.requests[0]!.remainingBudget?.costUsd, 0.5);

    await configure({ budgets: { spend: { period: '1d', maxRuns: 0 } } });
    const refused = await call(scripted({ content: VALID }), { requestName: 'both', requestsDirectory });
    failure(refused.error, 'BUDGET_EXCEEDED');
    assert.equal(refused.requests.length, 0);
    assert.equal(attemptEvents(refused.events, 'attempt-started').length, 0);
    assert.equal(refused.record.attempts, 0);
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0069_REQ_004: the limits in the variant digest
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0069-10000000_TC-DIGEST-LIMITS
test('WI-0069-10000000_TC-DIGEST-LIMITS variantDigest hashes the two limits only when one of them is 1 or more', () => {
  const inputs: VariantInputs = {
    promptTemplate: 'Describe $${topic}$$.',
    systemPrompt: 'Be brief.',
    outputSchema: null,
    provider: 'claude',
    model: 'sonnet',
    thinking: 'high',
    tools: [],
    limits: { maxFailedAttempts: 3, maxIterations: 3, maxToolRounds: null, maxToolCalls: null },
  };
  // The canonical texts, written by hand: members sorted by key, no whitespace.
  const rest = '"model":"sonnet","outputSchema":null,"promptTemplate":"Describe $${topic}$$.","provider":"claude","systemPrompt":"Be brief.","thinking":"high","tools":[]}';
  const six = '{"limits":{"maxCorrectionRounds":0,"maxFailedAttempts":3,"maxIterations":3,"maxProviderRetries":2,"maxToolCalls":null,"maxToolRounds":null},' + rest;
  const four = '{"limits":{"maxFailedAttempts":3,"maxIterations":3,"maxToolCalls":null,"maxToolRounds":null},' + rest;
  const withLimits = (limits: Json): string => variantDigest({ ...inputs, limits: { ...inputs.limits, ...limits } });

  assert.equal(withLimits({ maxProviderRetries: 2 }), sha256(six));
  assert.equal(withLimits({}), sha256(four));
  assert.equal(withLimits({ maxProviderRetries: 0, maxCorrectionRounds: 0 }), sha256(four));
  assert.notEqual(sha256(six), sha256(four));
  const both = withLimits({ maxProviderRetries: 2, maxCorrectionRounds: 1 });
  assert.notEqual(both, sha256(six));
  assert.notEqual(both, sha256(four));
});

// SDLC-TEST-CASE: WI-0069-10000000_TC-DRY-RUN-V4
test('WI-0069-10000000_TC-DRY-RUN-V4 the dry-run prints variant/v4 for a request with a limit, with the digest of its run record', async () => {
  await withBundles({
    limited: { 'prompt.md': 'Say something.', 'defaults.json': { maxCorrectionRounds: 1 } },
    zero: { 'prompt.md': 'Say something.', 'defaults.json': { maxCorrectionRounds: 0 } },
    unset: { 'prompt.md': 'Say something.' },
    schemas: {
      'prompt.md': 'Say something.',
      'taskSchema.json': { type: 'string' },
      'variants.json': variantsV3({ a: {}, b: { limits: { maxProviderRetries: 2 } } }),
    },
  }, async ({ requests: requestsDirectory }) => {
    const v1 = await compiled('schemas/variant/v1/variant.schema.json');
    const v3 = await compiled('schemas/variant/v3/variant.schema.json');
    const v4 = await compiled('schemas/variant/v4/variant.schema.json');

    const limited = await dryRun('limited');
    assert.equal(v4.validate(limited), true, JSON.stringify(v4.validate.errors));
    assert.equal(limited.schema, V4_ID);
    assert.ok(!('name' in limited) && !('taskSchema' in limited));
    assert.equal(limited.limits.maxProviderRetries, 0);
    assert.equal(limited.limits.maxCorrectionRounds, 1);
    assert.equal(limited.digest, variantDigest(printedInputs(limited)));
    const recorded = await call(scripted({ content: 'answer' }), { requestName: 'limited', requestsDirectory });
    assert.equal(recorded.record.variant?.digest, limited.digest);

    // The bundle without the key and with 0 are asked alike, and as before.
    const unset = await dryRun('unset');
    const zero = await dryRun('zero');
    assert.deepEqual(zero, unset);
    assert.equal(v1.validate(unset), true, JSON.stringify(v1.validate.errors));
    assert.equal(unset.schema, V1_ID);
    assert.deepEqual(Object.keys(unset.limits).sort(), ['maxFailedAttempts', 'maxIterations', 'maxToolCalls', 'maxToolRounds']);
    assert.notEqual(unset.digest, limited.digest);

    // A limit that only the caller sets reaches the digest of the record too.
    const set = await call(scripted({ content: 'answer' }), { requestName: 'unset', requestsDirectory, settings: { maxCorrectionRounds: 1 } });
    assert.equal(set.record.variant?.digest, limited.digest);

    const a = await dryRun('schemas', '--variant', 'a');
    const b = await dryRun('schemas', '--variant', 'b');
    assert.equal(v4.validate(b), true, JSON.stringify(v4.validate.errors));
    assert.equal(b.schema, V4_ID);
    assert.equal(b.name, 'b');
    assert.deepEqual(b.taskSchema, { type: 'string' });
    assert.equal(b.digest, variantDigest(printedInputs(b)));
    assert.equal(v3.validate(a), true, JSON.stringify(v3.validate.errors));
    assert.equal(a.schema, V3_ID);
    assert.notEqual(a.digest, b.digest);

    const promoted = await run(['variant', 'promote', 'schemas', 'b']);
    assert.equal(promoted.exitCode, 0, promoted.stderr);
    const document = JSON.parse(promoted.stdout) as Json;
    assert.equal(document.before.digest, a.digest);
    assert.equal(document.after.digest, b.digest);
  });
});

// SDLC-TEST-CASE: WI-0069-10000000_TC-VARIANT-V4-SCHEMA
test('WI-0069-10000000_TC-VARIANT-V4-SCHEMA variant/v4 requires the six limits, allows name and taskSchema and stays closed', async () => {
  const { schema, validate } = await compiled('schemas/variant/v4/variant.schema.json');
  const v1 = (await compiled('schemas/variant/v1/variant.schema.json')).schema;
  const six = ['maxFailedAttempts', 'maxIterations', 'maxToolRounds', 'maxToolCalls', 'maxProviderRetries', 'maxCorrectionRounds'];
  assert.equal(schema.$id, V4_ID);
  assert.deepEqual([...schema.required].sort(), [...v1.required].sort());
  assert.ok(schema.required.includes('schema') && schema.required.includes('digest'));
  assert.deepEqual([...schema.properties.limits.required].sort(), [...six].sort());
  assert.deepEqual(Object.keys(schema.properties).sort(), [...v1.required, 'name', 'taskSchema'].sort());
  assert.equal(schema.additionalProperties, false);

  const examples = schema.examples as Json[];
  assert.ok(examples.length > 0);
  for (const example of examples) {
    assert.equal(validate(example), true, JSON.stringify(validate.errors));
    assert.equal(example.digest, variantDigest(printedInputs(example)), 'the digest of an example is that of its inputs');
  }

  const negatives = schema['x-negativeExamples'] as Array<{ name: string; data: Json }>;
  for (const negative of negatives) assert.equal(validate(negative.data), false, negative.name);
  assert.ok(negatives.some(({ data }) => Object.keys(data.limits).length === 4), 'a limits of four members');
  assert.ok(negatives.some(({ data }) => Object.keys(data).some((key) => !(key in schema.properties))), 'an extra member');
  assert.ok(negatives.some(({ data }) => data.limits.maxProviderRetries === 11 || data.limits.maxCorrectionRounds === 11), 'a limit of 11');
  assert.ok(negatives.some(({ data }) => data.schema === V3_ID), 'the v3 identifier');
});

// ---------------------------------------------------------------------------------------------
// WI-0069_REQ_006: without the limits nothing changes
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0069-10000000_TC-DEFAULT-ONE-CALL
test('WI-0069-10000000_TC-DEFAULT-ONE-CALL a request that sets neither limit makes one provider call, also with maxFailedAttempts and maxIterations', async () => {
  await withBundles({
    plain: judged(),
    bounded: judged({ maxFailedAttempts: 3, maxIterations: 3 }),
  }, async ({ requests: requestsDirectory }) => {
    const v1 = await compiled('schemas/variant/v1/variant.schema.json');
    for (const requestName of ['plain', 'bounded']) {
      const invalid = await call(scripted({ content: INVALID }), { requestName, requestsDirectory });
      assert.equal(invalid.result?.content, INVALID);
      assert.equal(invalid.requests.length, 1, requestName);
      assert.equal(invalid.record.status, 'success');
      assert.equal(invalid.record.attempts, 1);
      assert.equal(invalid.record.schemaValid, false);

      const error = new Error('lost');
      const thrown = await call(scripted(error), { requestName, requestsDirectory });
      assert.equal(thrown.error, error);
      assert.ok(!(thrown.error instanceof LlmFailure));
      assert.equal(thrown.requests.length, 1, requestName);
      assert.equal(thrown.record.status, 'provider_error');
      assert.equal(thrown.record.attempts, 1);
      assert.equal(thrown.record.failedAttempts, 1);
      assert.deepEqual(thrown.record.errorCodes, ['PROVIDER_REQUEST_FAILED']);

      // A provider that rejects with the code of an exhausted limit is recorded as before: no limit was used up.
      const own = new LlmFailure('ATTEMPTS_EXHAUSTED', 'retry', 'the provider gave up');
      const passed = await call(scripted(own), { requestName, requestsDirectory });
      assert.equal(passed.error, own);
      assert.equal(passed.record.status, 'provider_error');

      const document = await dryRun(requestName);
      assert.equal(v1.validate(document), true, JSON.stringify(v1.validate.errors));
    }
  });
});

/** One reply of the fake claude CLI; for a request with an output schema the claude provider reads `structured_output`. */
const reply = (result: string) => ({ stdout: { subtype: 'success', is_error: false, result, structured_output: JSON.parse(result) as unknown } });
const FAILED_REPLY = { stdout: { subtype: 'error_during_execution', is_error: true, result: 'the fake provider failed' }, exitCode: 1 };

// SDLC-TEST-CASE: WI-0069-10000000_TC-EVAL-ONE-CALL-PER-CASE
test('WI-0069-10000000_TC-EVAL-ONE-CALL-PER-CASE llm eval makes one provider call for each case unless the bundle sets a limit', async () => {
  const evalCase = { schema: 'https://schemas.handschuh.dev/llm/eval-case/v1', parameters: { topic: 'retries' }, grader: { type: 'equals', expected: { verdict: 'ok' } } };
  const parametersSchema = { type: 'object', additionalProperties: false, properties: { topic: { type: 'string' } } };
  for (const limited of [false, true]) {
    const bundle = { ...judged(limited ? { maxProviderRetries: 1 } : undefined), 'parameters.schema.json': parametersSchema, 'eval/a.json': evalCase, 'eval/b.json': evalCase };
    await withBundles({ judge: bundle }, async ({ root, log, responses }) => {
      await responses([FAILED_REPLY, reply(VALID), reply(VALID)]);
      const ran = await run(['eval', 'judge']);
      assert.equal(ran.exitCode, 0, ran.stderr);
      const invocations = (await readFile(log, 'utf8')).split('\n').filter(Boolean);
      assert.equal(invocations.length, limited ? 3 : 2);

      const records: RunRecord[] = [];
      for await (const entry of RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: join(root, 'runs') }).iterate()) {
        assert.ok('record' in entry, 'every line of the store is a valid run record');
        if (entry.record.evaluationId !== undefined) records.push(entry.record);
      }
      assert.equal(records.length, 2);
      if (limited) {
        assert.deepEqual(records.map((record) => record.status), ['success', 'success']);
        assert.equal(records[0]!.attempts, 2);
      } else {
        assert.deepEqual(records.map((record) => record.status), ['provider_error', 'success']);
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------
// WI-0069_REQ_005: the documents
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0069-10000000_TC-DOCUMENTATION
test('WI-0069-10000000_TC-DOCUMENTATION the documents describe the limits and the decision is recorded', async () => {
  const read = async (path: string) => (await readFile(join(repositoryRoot, path), 'utf8')).replace(/\s+/gu, ' ');
  const [contract, reference, readme, skill, signals, library] = await Promise.all(
    ['requests/README.md', 'docs/requests.md', 'README.md', 'SKILL.md', 'docs/quality-signals.md', 'docs/library.md'].map(read),
  ) as [string, string, string, string, string, string];
  const decisions = await readFile(join(repositoryRoot, 'requests/decisions.md'), 'utf8');

  for (const [name, text] of [['requests/README.md', contract], ['docs/requests.md', reference], ['SKILL.md', skill]] as const) {
    for (const needle of [...LIMIT_NAMES, 'A request that sets neither limit makes one provider call.']) {
      assert.ok(text.includes(needle), `${name} says: ${needle}`);
    }
  }
  for (const [name, text] of [['requests/README.md', contract], ['docs/requests.md', reference]] as const) {
    for (const needle of ['schemas/request-variants/v3/request-variants.schema.json', 'schemas/variant/v4/variant.schema.json', 'only when one of them is 1 or more']) {
      assert.ok(text.includes(needle), `${name} says: ${needle}`);
    }
  }
  for (const name of LIMIT_NAMES) assert.ok(readme.includes(name), `README.md names ${name}`);
  assert.ok(!signals.includes('and for a call that rejects, `schemaValid` stays `null`'));
  assert.ok(!skill.includes('with one provider delegation and returns'));
  assert.ok(!library.includes('with one provider delegation; it returns'));

  const d21 = decisions.indexOf('\n## D21 ');
  assert.notEqual(d21, -1);
  const entries = decisions.slice(d21).split(/\n(?=## )/u).filter((entry) => entry.trim() !== '').slice(1);
  assert.ok(entries.some((entry) => entry.startsWith('## D')
    && ['WI-0069', ...LIMIT_NAMES, 'confirm'].every((needle) => entry.includes(needle))), 'an entry after D21 records the decision and the confirmation');
});
