import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { LlmFailure } from '../src/errors.js';
import { completeRequest, resolveRequestVariant } from '../src/request.js';
import { RunStoreFactory } from '../src/run-store.js';
import type { RunRecord } from '../src/run-record.js';
import type { LlmProvider, ProviderCompletionRequest } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const VARIANTS_V1 = 'https://schemas.handschuh.dev/llm/request-variants/v1';
const VARIANTS_V2 = 'https://schemas.handschuh.dev/llm/request-variants/v2';
const RECORD_V1 = 'https://schemas.handschuh.dev/llm/run-record/v1';
const RECORD_V2 = 'https://schemas.handschuh.dev/llm/run-record/v2';
const PROMOTION_ID = 'https://schemas.handschuh.dev/llm/variant-promotion/v1';
const DIGEST = /^[0-9a-f]{64}$/u;

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

/** Bundle name to its files; a string is written as is, anything else as JSON. */
type Bundles = Readonly<Record<string, Readonly<Record<string, string | object>>>>;

interface Fixture {
  readonly root: string;
  readonly requests: string;
  /** The log of the fake claude CLI: one line per invocation. */
  readonly log: string;
  /** The run store root of the CLI runs. */
  readonly runs: string;
}

const STRUCTURED_REPLY = { stdout: { subtype: 'success', is_error: false, result: '', structured_output: { report: 'the report' } } };

/**
 * FIX-POLICY-BUNDLES support: bundles in a temporary request directory selected through LLM_CONFIG and a temporary
 * HOME, the fake claude CLI with its invocation log, and a temporary run store root. The environment is restored and
 * the directory removed, also when the operation fails.
 */
async function withBundles<T>(bundles: Bundles, operation: (fixture: Fixture) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-variant-policies-'));
  const requests = join(root, 'requests');
  const log = join(root, 'invocations.jsonl');
  const runs = join(root, 'runs');
  const overrides: Record<string, string> = {
    LLM_CONFIG: root,
    HOME: root,
    LLM_CLAUDE_EXECUTABLE: FAKE,
    FAKE_CLAUDE_RESPONSES: join(root, 'responses.json'),
    FAKE_CLAUDE_LOG: log,
    LLM_RUN_STORE: 'jsonl',
    LLM_RUN_STORE_ROOT: runs,
  };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  try {
    for (const [name, files] of Object.entries(bundles)) {
      await mkdir(join(requests, name), { recursive: true });
      for (const [suffix, content] of Object.entries(files)) {
        await writeFile(join(requests, name, `${name}.${suffix}`), typeof content === 'string' ? content : JSON.stringify(content));
      }
    }
    await writeFile(join(root, 'config.json'), JSON.stringify({ requestsDirectory: requests }));
    await writeFile(overrides.FAKE_CLAUDE_RESPONSES!, JSON.stringify([STRUCTURED_REPLY]));
    Object.assign(process.env, overrides);
    return await operation({ root, requests, log, runs });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `llm` with the given arguments and capture what it prints. */
async function run(args: readonly string[]): Promise<Captured> {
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

/** FIX-INJECTED-PROVIDER: records each request it receives and counts its calls. */
class CapturingProvider implements LlmProvider {
  readonly requests: ProviderCompletionRequest[] = [];

  async validate() {
    return { success: true as const, errors: [] };
  }

  async complete(request: ProviderCompletionRequest) {
    this.requests.push(request);
    return { content: 'provider answer', toolCalls: [], decision: 'stop' as const };
  }
}

/** FIX-RECORDING-STORE: keeps what completeRequest appends. */
class RecordingStore {
  readonly records: RunRecord[] = [];

  async append(record: RunRecord): Promise<void> {
    this.records.push(structuredClone(record));
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((record) => record.runId === runId);
  }

  async *iterate() {
    for (const record of this.records) yield { record };
  }
}

async function compiled(path: string): Promise<{ readonly schema: Record<string, any>; readonly validate: ValidateFunction }> {
  const schema = JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Record<string, any>;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return { schema, validate: ajv.compile(schema) };
}

async function invocations(log: string): Promise<number> {
  return (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
}

/** Every file under a directory, relative path to bytes; empty for a directory that does not exist. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else result[path.slice(root.length)] = (await readFile(path)).toString('base64');
    }
  };
  await walk(root);
  return result;
}

/** Every run record of a jsonl run store root. */
async function recordsUnder(root: string): Promise<RunRecord[]> {
  const names = (await readdir(root).catch(() => [] as string[])).filter((name) => name.endsWith('.jsonl')).sort();
  const records: RunRecord[] = [];
  for (const name of names) {
    for (const line of (await readFile(join(root, name), 'utf8')).split('\n').filter(Boolean)) records.push(JSON.parse(line) as RunRecord);
  }
  return records;
}

function printed(output: Captured): Record<string, any> {
  assert.equal(output.stderr, '', 'the command writes nothing to stderr');
  assert.equal(output.exitCode, 0);
  return JSON.parse(output.stdout) as Record<string, any>;
}

async function configurationFailure(operation: () => Promise<unknown>): Promise<LlmFailure> {
  try {
    await operation();
  } catch (error) {
    assert.ok(error instanceof LlmFailure, String(error));
    assert.equal(error.code, 'CONFIGURATION_INVALID');
    return error;
  }
  assert.fail('the call must reject');
}

/** The CLI ended as a configuration_error: exit 1, nothing on stdout, one JSON error on stderr. */
function assertConfigurationError(output: Captured, label: string): string {
  assert.equal(output.exitCode, 1, `${label}: ${output.stderr}`);
  assert.equal(output.stdout, '', `${label} prints nothing on stdout`);
  const error = JSON.parse(output.stderr) as { status: string; errors: Array<{ code: string; message: string }> };
  assert.equal(error.status, 'configuration_error', label);
  assert.equal(error.errors[0]!.code, 'CONFIGURATION_INVALID', label);
  return error.errors[0]!.message;
}

// ---------------------------------------------------------------------------------------------
// FIX-POLICY-BUNDLES
// ---------------------------------------------------------------------------------------------

const REPORT_FILES = {
  'prompt.md': 'Prepare a report for $${audience}$$.',
  'prompt.system.md': 'Be exact about $${audience}$$.',
  'outputSchema.json': { type: 'object', required: ['report'], properties: { report: { type: 'string', description: 'For $${audience}$$.' } } },
  'defaults.json': { model: 'sonnet', thinking: 'high', parameters: { audience: 'engineering' } },
  'parameters.schema.json': { type: 'object', additionalProperties: false, properties: { audience: { type: 'string' } } },
};

/** The variants of the `report` bundles: `base` has no override, `alt` changes provider, model and thinking. */
const REPORT_VARIANTS = {
  base: {},
  alt: { provider: 'openrouter', model: 'openai/gpt-5-nano', thinking: 'low' },
  brief: { model: 'haiku', thinking: 'low' },
};

function v2File(defaultName: string, policy: unknown, variants: object = REPORT_VARIANTS): Record<string, unknown> {
  return { schema: VARIANTS_V2, default: defaultName, variants, ...(policy === undefined ? {} : { policy }) };
}

/** A bundle with a required parameter, so a command without parameter values cannot construct its parameters. */
const PROMOTE_FILES = {
  'prompt.md': 'Prepare a report for $${audience}$$.',
  'parameters.schema.json': { type: 'object', required: ['audience'], additionalProperties: false, properties: { audience: { type: 'string' } } },
  'defaults.json': { model: 'sonnet', thinking: 'high' },
  'challenger.prompt.md': 'Prepare a short report for $${audience}$$.',
};
const PROMOTE_VARIANTS = {
  champion: {},
  challenger: { model: 'haiku', promptFile: 'report-promote.challenger.prompt.md', limits: { maxIterations: 2 } },
};
const PROMOTE_V1_VARIANTS = {
  base: {},
  alt: { thinking: 'low', model: 'haiku', limits: { maxFailedAttempts: 1 } },
};

const BUNDLES: Bundles = {
  report: { ...REPORT_FILES, 'variants.json': v2File('base', { type: 'fixed' }) },
  'report-v1': { ...REPORT_FILES, 'variants.json': { schema: VARIANTS_V1, default: 'alt', variants: REPORT_VARIANTS } },
  'report-fixed': { ...REPORT_FILES, 'variants.json': v2File('alt', { type: 'fixed' }) },
  'report-split': { ...REPORT_FILES, 'variants.json': v2File('base', { type: 'split', weights: { base: 0, alt: 100 } }) },
  'report-plain': { ...REPORT_FILES },
  'report-ghost': { ...REPORT_FILES, 'variants.json': v2File('base', { type: 'split', weights: { base: 1, phantom: 1 } }) },
  'report-zero': { ...REPORT_FILES, 'variants.json': v2File('base', { type: 'split', weights: { base: 0, alt: 0 } }) },
  'report-no-policy': { ...REPORT_FILES, 'variants.json': v2File('base', undefined) },
  'report-promote': { ...PROMOTE_FILES, 'variants.json': v2File('champion', { type: 'split', weights: { champion: 90, challenger: 10 } }, PROMOTE_VARIANTS) },
  'report-v1-promote': { ...PROMOTE_FILES, 'variants.json': { schema: VARIANTS_V1, default: 'base', variants: PROMOTE_V1_VARIANTS } },
};

/** The variants files of every bundle that has one, relative path to bytes. */
async function variantsFiles(requests: string): Promise<Record<string, string>> {
  const files = await snapshot(requests);
  return Object.fromEntries(Object.entries(files).filter(([path]) => path.endsWith('.variants.json')));
}

// ---------------------------------------------------------------------------------------------
// WI-0039_REQ_001: the variants file policy
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0039-10000000_TC-REQUEST-VARIANTS-V2-SCHEMA
test('WI-0039-10000000_TC-REQUEST-VARIANTS-V2-SCHEMA request-variants/v2 adds the required policy to request-variants/v1 and validates its examples and negative examples', async () => {
  const v1 = await compiled('schemas/request-variants/v1/request-variants.schema.json');
  const v2 = await compiled('schemas/request-variants/v2/request-variants.schema.json');
  assert.equal(v2.schema.$id, VARIANTS_V2);
  assert.equal(v2.schema.properties.schema.const, VARIANTS_V2);
  assert.deepEqual([...v2.schema.required].sort(), [...v1.schema.required, 'policy'].sort());
  assert.equal(v2.schema.additionalProperties, false);
  assert.deepEqual(Object.keys(v2.schema.properties).sort(), [...Object.keys(v1.schema.properties), 'policy'].sort());
  for (const branch of v2.schema.properties.policy.oneOf as Array<Record<string, any>>) assert.equal(branch.additionalProperties, false, 'each policy type is closed');

  assert.ok(v2.schema.examples.length >= 2);
  for (const [index, example] of v2.schema.examples.entries()) assert.equal(v2.validate(example), true, `example ${index}: ${JSON.stringify(v2.validate.errors)}`);
  const split = (v2.schema.examples as Array<Record<string, any>>).find((example) => example.policy.type === 'split');
  assert.deepEqual(split?.policy.weights, { champion: 90, challenger: 10 });
  assert.ok((v2.schema.examples as Array<Record<string, any>>).some((example) => example.policy.type === 'fixed'));

  const names = (v2.schema['x-negativeExamples'] as Array<{ name: string; data: unknown; reason: string }>).map((entry) => entry.name);
  for (const required of ['missing-policy', 'split-without-weights', 'negative-weight', 'fractional-weight', 'fixed-with-weights', 'unknown-policy-type', 'v1-schema-identifier']) {
    assert.ok(names.includes(required), `a negative example is named ${required}`);
  }
  for (const entry of v2.schema['x-negativeExamples'] as Array<{ name: string; data: unknown; reason: string }>) {
    assert.equal(v2.validate(entry.data), false, `${entry.name} must fail: ${entry.reason}`);
  }

  // The v2 files of FIX-POLICY-BUNDLES that must select validate; the version a file names decides which schema applies.
  for (const name of ['report', 'report-fixed', 'report-split', 'report-promote']) {
    const file = BUNDLES[name]!['variants.json'];
    assert.equal(v2.validate(file), true, `${name}: ${JSON.stringify(v2.validate.errors)}`);
    assert.equal(v1.validate(file), false, `request-variants/v1 does not accept the v2 file of ${name}`);
  }
  assert.equal(v2.validate(BUNDLES['report-v1']!['variants.json']), false, 'a v1 file is not a v2 document');
  assert.equal(v1.validate(BUNDLES['report-v1']!['variants.json']), true, 'request-variants/v1 stays valid');
});

// SDLC-TEST-CASE: WI-0039-10000000_TC-POLICY-INVALID
test('WI-0039-10000000_TC-POLICY-INVALID a split policy that cannot select, or a v2 file without a policy, is a configuration_error before any provider call', async () => {
  await withBundles(BUNDLES, async ({ requests, log }) => {
    for (const name of ['report-ghost', 'report-zero', 'report-no-policy']) {
      const provider = new CapturingProvider();
      const failure = await configurationFailure(() => completeRequest({ requestName: name, requestsDirectory: requests, provider, runStore: new RecordingStore() }));
      assert.ok(failure.message.includes(name), `${name}: the message names the request: ${failure.message}`);
      assert.equal(provider.requests.length, 0, `${name}: the provider is never called`);

      const output = await run(['req', name]);
      assertConfigurationError(output, name);
      assert.equal(await invocations(log), 0, `${name}: the CLI starts no provider`);
    }
    const ghost = await configurationFailure(() => completeRequest({ requestName: 'report-ghost', requestsDirectory: requests, provider: new CapturingProvider(), runStore: new RecordingStore() }));
    assert.ok(ghost.message.includes('phantom'), `the message names the undeclared variant: ${ghost.message}`);
    // The dry-run reports the same failure.
    const dry = await run(['req', 'report-zero', '--dry-run']);
    assertConfigurationError(dry, 'dry-run of report-zero');
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0039_REQ_002: policy selection
// ---------------------------------------------------------------------------------------------

interface Selection {
  readonly name: string;
  readonly selection: string;
}
type SelectFunction = (policy: unknown, defaultName: string, explicit: string | undefined, seed: number) => Selection;

/** The selection function, looked up at call time, so the file also loads against a source that has no selection yet. */
async function selectVariant(): Promise<SelectFunction> {
  const module = await import('../src/variant-selection.js') as { selectVariant: SelectFunction };
  return module.selectVariant;
}

// SDLC-TEST-CASE: WI-0039-10000000_TC-SELECTION-FUNCTION
test('WI-0039-10000000_TC-SELECTION-FUNCTION the selection function is deterministic per seed, proportional to the weights, never picks weight 0, and lets an explicit choice win', async () => {
  const select = await selectVariant();
  const SEEDS = 10000;
  const count = (policy: unknown, defaultName: string, explicit?: string): Map<string, number> => {
    const counts = new Map<string, number>();
    for (let seed = 0; seed < SEEDS; seed += 1) {
      const chosen = select(policy, defaultName, explicit, seed);
      counts.set(chosen.name, (counts.get(chosen.name) ?? 0) + 1);
    }
    return counts;
  };

  const champion = { type: 'split', weights: { champion: 90, challenger: 10 } };
  assert.deepEqual(select(champion, 'champion', undefined, 4242), select(champion, 'champion', undefined, 4242), 'the same seed selects the same variant');
  const split = count(champion, 'champion');
  assert.ok(split.get('champion')! >= 8800 && split.get('champion')! <= 9200, `champion was selected ${split.get('champion')} times`);
  assert.equal(split.get('challenger'), SEEDS - split.get('champion')!);
  assert.equal(select(champion, 'champion', undefined, 1).selection, 'split');

  const shares = count({ type: 'split', weights: { a: 1, b: 1, c: 2 } }, 'a');
  for (const [name, expected] of [['a', 0.25], ['b', 0.25], ['c', 0.5]] as const) {
    assert.ok(Math.abs(shares.get(name)! - expected * SEEDS) <= 0.02 * SEEDS, `${name} was selected ${shares.get(name)} times of ${SEEDS}`);
  }

  const edge = count({ type: 'split', weights: { a: 0, b: 5 } }, 'a');
  assert.deepEqual([...edge.keys()], ['b'], 'a variant of weight 0 and a variant the weights do not name are never selected');
  assert.equal(edge.get('b'), SEEDS);

  const fixed = count({ type: 'fixed' }, 'b');
  assert.deepEqual([...fixed.keys()], ['b']);
  assert.equal(select({ type: 'fixed' }, 'b', undefined, 7).selection, 'fixed');

  const explicit = count({ type: 'split', weights: { a: 0, b: 5 } }, 'b', 'a');
  assert.deepEqual([...explicit.keys()], ['a'], 'an explicit choice wins, also for weight 0');
  assert.deepEqual(select({ type: 'split', weights: { a: 0, b: 5 } }, 'b', 'a', 3), { name: 'a', selection: 'explicit' });
});

// SDLC-TEST-CASE: WI-0039-10000000_TC-POLICY-SELECTION
test('WI-0039-10000000_TC-POLICY-SELECTION the policy selects the variant of a run and a dry-run when none is named, and an explicit choice wins', async () => {
  await withBundles(BUNDLES, async ({ requests }) => {
    const ask = async (requestName: string, variant?: string) => {
      const provider = new CapturingProvider();
      const options = { requestName, requestsDirectory: requests, ...(variant === undefined ? {} : { variant }) };
      await completeRequest({ ...options, provider, runStore: new RecordingStore() });
      assert.equal(provider.requests.length, 1);
      return provider.requests[0]!;
    };
    const dryRun = async (requestName: string, ...extra: string[]) => printed(await run(['req', requestName, '--dry-run', ...extra]));

    // split with weights base 0 / alt 100 selects alt, every time.
    for (let call = 0; call < 3; call += 1) {
      assert.equal((await ask('report-split')).model, 'openai/gpt-5-nano', 'completeRequest asks with the model of alt');
      assert.equal((await dryRun('report-split')).name, 'alt');
    }
    assert.equal((await ask('report-split', 'base')).model, 'sonnet', 'the explicit choice wins over a weight of 0');
    assert.equal((await dryRun('report-split', '--variant', 'base')).name, 'base');
    assert.equal((await dryRun('report-split', '--variant', 'base')).model, 'sonnet');

    // fixed and request-variants/v1 select the default.
    for (const name of ['report-fixed', 'report-v1']) {
      assert.equal((await ask(name)).model, 'openai/gpt-5-nano', `${name}: completeRequest resolves alt`);
      assert.equal((await dryRun(name)).name, 'alt', `${name}: the dry-run resolves alt`);
      assert.equal((await ask(name, 'brief')).model, 'haiku', `${name}: an explicit choice wins`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0039_REQ_003: the run record notes the selection
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0039-10000000_TC-RUN-RECORD-V2-SCHEMA
test('WI-0039-10000000_TC-RUN-RECORD-V2-SCHEMA run-record/v2 adds variant.selection to run-record/v1 and validates its examples and negative examples', async () => {
  const v1 = await compiled('schemas/run-record/v1/run-record.schema.json');
  const v2 = await compiled('schemas/run-record/v2/run-record.schema.json');
  assert.equal(v2.schema.$id, RECORD_V2);
  assert.equal(v2.schema.properties.schema.const, RECORD_V2);
  assert.deepEqual(v2.schema.required, v1.schema.required);
  assert.equal(v2.schema.additionalProperties, false);
  assert.deepEqual(Object.keys(v2.schema.properties), Object.keys(v1.schema.properties));
  assert.equal(v2.schema.properties.variant.additionalProperties, false);
  assert.deepEqual(Object.keys(v2.schema.properties.variant.properties).sort(), [...Object.keys(v1.schema.properties.variant.properties), 'selection'].sort());
  assert.deepEqual([...v2.schema.properties.variant.properties.selection.enum].sort(), ['explicit', 'fixed', 'split']);

  for (const [index, example] of (v2.schema.examples as unknown[]).entries()) assert.equal(v2.validate(example), true, `example ${index}: ${JSON.stringify(v2.validate.errors)}`);
  const named = (v2.schema.examples as Array<Record<string, any>>).find((example) => example.variant?.selection !== undefined);
  assert.ok(named && typeof named.variant.name === 'string' && DIGEST.test(named.variant.digest), 'an example holds digest, name and selection');
  assert.equal(v1.validate(named), false, 'run-record/v1 does not accept a v2 record');

  const entries = v2.schema['x-negativeExamples'] as Array<{ name: string; data: unknown; reason: string }>;
  for (const required of ['selection-outside-enum', 'name-without-selection', 'selection-without-name', 'v1-schema-identifier']) {
    assert.ok(entries.some((entry) => entry.name === required), `a negative example is named ${required}`);
  }
  for (const entry of entries) assert.equal(v2.validate(entry.data), false, `${entry.name} must fail: ${entry.reason}`);
});

// SDLC-TEST-CASE: WI-0039-10000000_TC-RECORD-SELECTION
test('WI-0039-10000000_TC-RECORD-SELECTION completeRequest and llm req record how the variant was chosen as run-record/v2, and every other record stays run-record/v1', async () => {
  const v1 = await compiled('schemas/run-record/v1/run-record.schema.json');
  const v2 = await compiled('schemas/run-record/v2/run-record.schema.json').catch(() => undefined);
  await withBundles(BUNDLES, async ({ requests, log, runs }) => {
    const store = new RecordingStore();
    const ask = async (requestName: string, extra: Record<string, unknown> = {}) => {
      const options = { requestName, requestsDirectory: requests, ...extra };
      const before = store.records.length;
      await completeRequest({ ...options, provider: new CapturingProvider(), runStore: store });
      assert.equal(store.records.length, before + 1, `${requestName} appends exactly one record`);
      return { record: store.records.at(-1)!, dryRun: await resolveRequestVariant(options) };
    };
    const assertV2 = (record: unknown) => assert.equal(v2?.validate(record), true, `a run-record/v2 document: ${JSON.stringify(v2?.validate.errors ?? 'schemas/run-record/v2 is missing')}`);

    const alt = await ask('report', { variant: 'alt' });
    assertV2(alt.record);
    assert.equal(alt.record.schema, RECORD_V2);
    assert.deepEqual(alt.record.variant, { digest: alt.dryRun.digest, name: 'alt', selection: 'explicit' });

    const fromV1 = await ask('report-v1');
    assertV2(fromV1.record);
    assert.deepEqual(fromV1.record.variant, { digest: fromV1.dryRun.digest, name: 'alt', selection: 'fixed' });
    const fixed = await ask('report-fixed');
    assertV2(fixed.record);
    assert.deepEqual(fixed.record.variant, { digest: fixed.dryRun.digest, name: 'alt', selection: 'fixed' });
    const split = await ask('report-split');
    assertV2(split.record);
    assert.deepEqual(split.record.variant, { digest: split.dryRun.digest, name: 'alt', selection: 'split' });

    const plain = await ask('report-plain');
    assert.equal(v1.validate(plain.record), true, JSON.stringify(v1.validate.errors));
    assert.equal(plain.record.schema, RECORD_V1);
    assert.deepEqual(plain.record.variant, { digest: plain.dryRun.digest });
    assert.equal('name' in plain.record.variant!, false);
    assert.equal('selection' in plain.record.variant!, false);

    const before = store.records.length;
    await assert.rejects(completeRequest({ requestName: 'report', requestsDirectory: requests, variant: 'missing', provider: new CapturingProvider(), runStore: store }));
    assert.equal(store.records.length, before + 1, 'a call that rejects appends one record');
    const rejected = store.records.at(-1)!;
    assert.equal(v1.validate(rejected), true, JSON.stringify(v1.validate.errors));
    assert.equal(rejected.schema, RECORD_V1);
    assert.equal(rejected.variant, undefined);

    const runsBefore = (await recordsUnder(runs)).length;
    const output = await run(['req', 'report', '--variant', 'brief']);
    assert.equal(output.exitCode, 0, output.stderr);
    assert.equal(await invocations(log), 1);
    const after = await recordsUnder(runs);
    assert.equal(after.length, runsBefore + 1, 'the CLI run adds exactly one record');
    assertV2(after.at(-1));
    assert.equal(after.at(-1)!.variant?.name, 'brief');
    assert.equal(after.at(-1)!.variant?.selection, 'explicit');
  });
});

/** A valid run record with only the required members. */
function recordOf(schema: string, runId: string, extra: Record<string, unknown> = {}): RunRecord {
  return {
    schema,
    runId,
    tags: {},
    inputDigest: null,
    provider: null,
    model: null,
    attempts: 0,
    failedAttempts: 0,
    correctionRetries: 0,
    toolRounds: 0,
    toolCalls: 0,
    stopReason: null,
    startedAt: '2026-12-17T10:00:00.000Z',
    durationMs: 1,
    usage: {},
    cost: { amount: null, currency: null, source: 'unknown' },
    status: 'success',
    schemaValid: null,
    errorCodes: [],
    ...extra,
  } as unknown as RunRecord;
}

// SDLC-TEST-CASE: WI-0039-10000000_TC-STORE-RECORD-VERSIONS
test('WI-0039-10000000_TC-STORE-RECORD-VERSIONS the jsonl store appends, reads and iterates run-record/v1 and run-record/v2 records and rejects what the version it names does not allow', async () => {
  const root = await mkdtemp(join(tmpdir(), 'llm-variant-policies-store-'));
  try {
    const store = RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
    const digest = 'a'.repeat(64);
    const one = recordOf(RECORD_V1, 'run-v1', { variant: { digest } });
    const two = recordOf(RECORD_V2, 'run-v2', { variant: { digest, name: 'alt', selection: 'split' } });
    await store.append(one);
    await store.append(two);
    assert.deepEqual(await store.read('run-v1'), one);
    assert.deepEqual(await store.read('run-v2'), two);
    const entries = [];
    for await (const entry of store.iterate()) entries.push(entry);
    assert.deepEqual(entries, [{ record: one }, { record: two }], 'both versions are yielded, with no invalid-line entry');

    const before = await snapshot(root);
    await assert.rejects(store.append(recordOf(RECORD_V2, 'run-bad-selection', { variant: { digest, name: 'alt', selection: 'random' } })));
    await assert.rejects(store.append(recordOf(RECORD_V1, 'run-v1-selection', { variant: { digest, name: 'alt', selection: 'fixed' } })));
    assert.deepEqual(await snapshot(root), before, 'a rejected append leaves every file unchanged');

    const { usage: _usage, ...withoutUsage } = recordOf(RECORD_V2, 'run-no-usage', { variant: { digest, name: 'alt', selection: 'fixed' } }) as unknown as Record<string, unknown>;
    const file = Object.keys(before)[0]!;
    await appendFile(join(root, file), `${JSON.stringify(withoutUsage)}\n`);
    const invalid = [];
    for await (const entry of store.iterate()) if ('invalid' in entry) invalid.push(entry.invalid);
    assert.equal(invalid.length, 1);
    assert.equal(invalid[0]!.file, join(root, file));
    assert.equal(invalid[0]!.line, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// WI-0039_REQ_004: llm variant promote
// ---------------------------------------------------------------------------------------------

async function variantsOf(requests: string, name: string): Promise<Record<string, any>> {
  return JSON.parse(await readFile(join(requests, name, `${name}.variants.json`), 'utf8')) as Record<string, any>;
}

// SDLC-TEST-CASE: WI-0039-10000000_TC-PROMOTE
test('WI-0039-10000000_TC-PROMOTE llm variant promote makes the variant the default, resets a split policy and prints the before and after digests without touching the run store', async () => {
  const promotion = await compiled('schemas/variant-promotion/v1/variant-promotion.schema.json').catch(() => undefined);
  const v2 = await compiled('schemas/request-variants/v2/request-variants.schema.json').catch(() => undefined);
  await withBundles(BUNDLES, async ({ requests, runs }) => {
    // A run store that already holds records.
    const store = RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: runs });
    await store.append(recordOf(RECORD_V1, 'earlier-1'));
    await store.append(recordOf(RECORD_V2, 'earlier-2', { variant: { digest: 'b'.repeat(64), name: 'champion', selection: 'explicit' } }));
    const storeBefore = await snapshot(runs);

    const digestOf = async (name: string, variant?: string): Promise<string> => {
      const document = printed(await run(['req', name, '--dry-run', ...(variant === undefined ? [] : ['--variant', variant]), '--parameters', '{"audience":"finance"}']));
      assert.match(document.digest, DIGEST);
      return document.digest as string;
    };
    const champion = await digestOf('report-promote', 'champion');
    const challenger = await digestOf('report-promote', 'challenger');
    assert.notEqual(champion, challenger);
    const fileBefore = await variantsOf(requests, 'report-promote');

    const output = await run(['variant', 'promote', 'report-promote', 'challenger']);
    const document = printed(output);
    assert.equal(promotion?.validate(document), true, JSON.stringify(promotion?.validate.errors ?? 'schemas/variant-promotion/v1 is missing'));
    assert.deepEqual(document, {
      schema: PROMOTION_ID,
      request: 'report-promote',
      before: { name: 'champion', digest: champion },
      after: { name: 'challenger', digest: challenger },
    });

    const fileAfter = await variantsOf(requests, 'report-promote');
    assert.equal(v2?.validate(fileAfter), true, JSON.stringify(v2?.validate.errors ?? 'schemas/request-variants/v2 is missing'));
    assert.equal(fileAfter.default, 'challenger');
    assert.deepEqual(fileAfter.policy, { type: 'fixed' });
    assert.deepEqual(fileAfter.variants, fileBefore.variants);
    assert.equal(fileAfter.schema, VARIANTS_V2);
    const written = await readFile(join(requests, 'report-promote', 'report-promote.variants.json'), 'utf8');
    assert.ok(written.endsWith('}\n'), 'the file ends with a newline');

    const defaultRun = printed(await run(['req', 'report-promote', '--dry-run', '--parameters', '{"audience":"finance"}']));
    assert.equal(defaultRun.name, 'challenger');
    assert.equal(defaultRun.digest, challenger);
    assert.equal(await digestOf('report-promote', 'champion'), champion, 'a promotion changes no variant digest');
    assert.deepEqual(await snapshot(runs), storeBefore, 'every file of the run store is unchanged and none is added');

    // A request-variants/v1 file stays a v1 document.
    const baseDigest = await digestOf('report-v1-promote', 'base');
    const altDigest = await digestOf('report-v1-promote', 'alt');
    const v1Before = await variantsOf(requests, 'report-v1-promote');
    assert.deepEqual(printed(await run(['variant', 'promote', 'report-v1-promote', 'alt'])), {
      schema: PROMOTION_ID,
      request: 'report-v1-promote',
      before: { name: 'base', digest: baseDigest },
      after: { name: 'alt', digest: altDigest },
    });
    const v1After = await variantsOf(requests, 'report-v1-promote');
    assert.equal(v1After.schema, VARIANTS_V1);
    assert.equal(v1After.default, 'alt');
    assert.equal('policy' in v1After, false);
    assert.deepEqual(v1After.variants, v1Before.variants);
    assert.deepEqual(await snapshot(runs), storeBefore, 'the run store is still unchanged');
  });
});

// SDLC-TEST-CASE: WI-0039-10000000_TC-PROMOTE-REFUSED
test('WI-0039-10000000_TC-PROMOTE-REFUSED llm variant promote refuses an undeclared variant, a bundle without variants, a missing request and an invalid file, and a wrong argument count is a usage error', async () => {
  await withBundles(BUNDLES, async ({ requests, runs, log }) => {
    const before = await variantsFiles(requests);
    assert.ok(Object.keys(before).length >= 8);

    const missing = assertConfigurationError(await run(['variant', 'promote', 'report-promote', 'missing']), 'undeclared variant');
    for (const term of ['missing', 'champion', 'challenger']) assert.ok(missing.includes(term), `the message names ${term}: ${missing}`);
    assertConfigurationError(await run(['variant', 'promote', 'report-plain', 'base']), 'bundle without a variants file');
    assertConfigurationError(await run(['variant', 'promote', 'no-such-request', 'base']), 'request that no directory holds');
    assertConfigurationError(await run(['variant', 'promote', 'report-no-policy', 'base']), 'variants file that does not validate');
    assertConfigurationError(await run(['variant', 'promote', 'report-ghost', 'base']), 'split that names an undeclared variant');
    assert.deepEqual(await variantsFiles(requests), before, 'every variants file is byte for byte unchanged');

    for (const args of [['variant', 'promote', 'report-promote'], ['variant'], ['variant', 'promote'], ['variant', 'demote', 'report-promote', 'challenger'], ['variant', 'promote', 'report-promote', 'challenger', 'extra']]) {
      const output = await run(args);
      assert.equal(output.exitCode, 2, `${args.join(' ')}: ${output.stderr}`);
      assert.equal(output.stdout, '');
    }
    assert.deepEqual(await variantsFiles(requests), before, 'a usage error changes no file');
    assert.deepEqual(await recordsUnder(runs), [], 'no refusal appends a run record');
    assert.equal(await invocations(log), 0, 'llm variant is never continued as a chat prompt');
  });
});

// SDLC-TEST-CASE: WI-0039-10000000_TC-VARIANT-PROMOTION-SCHEMA
test('WI-0039-10000000_TC-VARIANT-PROMOTION-SCHEMA variant-promotion/v1 is a closed document of request, before and after, each with a name and a digest', async () => {
  const promotion = await compiled('schemas/variant-promotion/v1/variant-promotion.schema.json');
  const { schema } = promotion;
  assert.equal(schema.$id, PROMOTION_ID);
  assert.equal(schema.properties.schema.const, PROMOTION_ID);
  assert.deepEqual([...schema.required].sort(), ['after', 'before', 'request', 'schema']);
  assert.equal(schema.additionalProperties, false);
  for (const side of ['before', 'after']) {
    assert.equal(schema.properties[side].additionalProperties, false);
    assert.deepEqual([...schema.properties[side].required].sort(), ['digest', 'name']);
    assert.equal(schema.properties[side].properties.digest.pattern, '^[0-9a-f]{64}$');
  }
  assert.ok(schema.examples.length >= 1);
  for (const [index, example] of (schema.examples as unknown[]).entries()) assert.equal(promotion.validate(example), true, `example ${index}: ${JSON.stringify(promotion.validate.errors)}`);
  const entries = schema['x-negativeExamples'] as Array<{ name: string; data: unknown; reason: string }>;
  for (const required of ['missing-after', 'undefined-member', 'digest-not-hex']) assert.ok(entries.some((entry) => entry.name === required), `a negative example is named ${required}`);
  for (const entry of entries) assert.equal(promotion.validate(entry.data), false, `${entry.name} must fail: ${entry.reason}`);
});

// ---------------------------------------------------------------------------------------------
// WI-0039_REQ_005: documentation and the usage line
// ---------------------------------------------------------------------------------------------

/** The text of one `## ` section: from its heading to the next `## ` heading. */
function section(document: string, heading: (title: string) => boolean): string {
  const lines = document.split('\n');
  const start = lines.findIndex((line) => line.startsWith('## ') && heading(line.slice(3)));
  assert.notEqual(start, -1, 'the section exists');
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

// SDLC-TEST-CASE: WI-0039-10000000_TC-DOCUMENTATION
test('WI-0039-10000000_TC-DOCUMENTATION README.md, SKILL.md and requests/README.md describe policies, the recorded selection and promotion', async () => {
  const [readme, skill, contract] = await Promise.all(['README.md', 'SKILL.md', 'requests/README.md'].map((path) => readFile(join(repositoryRoot, path), 'utf8')));
  const common = [
    'schemas/request-variants/v2/request-variants.schema.json',
    'split',
    'weights',
    'variant.selection',
    'schemas/run-record/v2/run-record.schema.json',
    'llm variant promote',
    'schemas/variant-promotion/v1/variant-promotion.schema.json',
  ];
  for (const [name, text] of [['README.md', readme!], ['SKILL.md', skill!]] as const) {
    for (const term of common) assert.ok(text.includes(term), `${name} names ${term}`);
  }
  const variants = section(contract!, (title) => /variant/iu.test(title));
  for (const term of ['policy', 'fixed', 'split', 'weights', 'explicit', 'variant.selection', 'llm variant promote']) {
    assert.ok(variants.includes(term), `the variants section of requests/README.md names ${term}`);
  }
});

// SDLC-TEST-CASE: WI-0039-10000000_TC-HELP-LINE
test('WI-0039-10000000_TC-HELP-LINE llm --help prints the usage line of llm variant promote', async () => {
  const output = await run(['--help']);
  assert.equal(output.exitCode, 0);
  const line = output.stdout.split('\n').map((entry) => entry.trimStart().replace(/^Usage: /u, '')).find((entry) => entry.startsWith('llm variant promote <request-name> <variant>'));
  assert.ok(line, 'llm --help prints the usage line');
});
