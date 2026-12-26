// The variant digests of a named request without parameter values (WI-0076). Every case is provider-free: temporary
// request bundles, a scripted provider (llm/testing) and an in-memory run store for the completeRequest calls the
// digests are compared with, and the fake claude CLI with a temporary run store for what the export must not do.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  completeRequest,
  LlmFailure,
  ParameterValidationFailure,
  resolveRequestVariantDigests,
  type CompleteRequestOptions,
  type RequestVariantDigests,
  type RunRecord,
  type RunStore,
  type RunStoreEntry,
} from '../src/index.js';
import { createScriptedProvider } from '../src/testing.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const VARIANTS_V2 = 'https://schemas.handschuh.dev/llm/request-variants/v2';
const VARIANTS_V3 = 'https://schemas.handschuh.dev/llm/request-variants/v3';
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
  /** The configured run store root. */
  readonly runs: string;
}

/** Write each bundle below `directory`, as `<name>/<name>.<suffix>`. */
async function writeBundles(directory: string, bundles: Bundles): Promise<void> {
  for (const [name, files] of Object.entries(bundles)) {
    await mkdir(join(directory, name), { recursive: true });
    for (const [suffix, content] of Object.entries(files)) {
      await writeFile(join(directory, name, `${name}.${suffix}`), typeof content === 'string' ? content : JSON.stringify(content));
    }
  }
}

/**
 * FIX-BUNDLES and FIX-RECORDING: bundles in a temporary request directory selected through a config.json in a temporary
 * LLM_CONFIG and HOME, with the fake claude CLI, its invocation log and an empty temporary run store. The environment is
 * restored and the directory removed, also when the operation fails.
 */
async function withBundles(bundles: Bundles, operation: (fixture: Fixture) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'llm-request-variant-digests-'));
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
    await writeBundles(requests, bundles);
    await writeFile(join(root, 'config.json'), JSON.stringify({ requestsDirectory: requests }));
    await writeFile(overrides.FAKE_CLAUDE_RESPONSES!, '[]');
    Object.assign(process.env, overrides);
    await operation({ root, requests, log, runs });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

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

/** The options the export takes. */
type Options = Parameters<typeof resolveRequestVariantDigests>[0];

/** Parameter values every bundle with a parameters schema accepts. */
const PARAMETERS = { subject: 'the thing' };

/** A `completeRequest` call with a scripted provider and an in-memory run store. */
function complete(options: CompleteRequestOptions, store = new RecordingStore()) {
  return completeRequest({ provider: createScriptedProvider(() => ({ content: '{}' })), runStore: store, ...options });
}

/** The `variant.digest` of the run record of a successful `completeRequest` call with these options and valid parameters. */
async function recordedDigest(options: Options): Promise<string> {
  const store = new RecordingStore();
  await complete({ ...options, parameters: PARAMETERS }, store);
  assert.equal(store.records.length, 1);
  const digest = store.records[0]!.variant?.digest;
  assert.match(String(digest), DIGEST);
  return digest!;
}

/** Assert that the export, without parameters, gives exactly the recorded digest of the same options, and return it. */
async function assertRecordedDigest(options: Options, label: string): Promise<string> {
  const recorded = await recordedDigest(options);
  assert.deepStrictEqual(await resolveRequestVariantDigests(options), { digest: recorded }, label);
  return recorded;
}

/** The listed variants of a result without a `digest`, by name. */
function listed(result: RequestVariantDigests): readonly { readonly name: string; readonly digest: string; readonly weight: number }[] {
  assert.deepStrictEqual(Object.keys(result), ['variants']);
  assert.ok('variants' in result);
  return [...result.variants].sort((left, right) => left.name.localeCompare(right.name));
}

async function rejection(operation: () => Promise<unknown>): Promise<LlmFailure> {
  try {
    await operation();
  } catch (error) {
    assert.ok(error instanceof LlmFailure, String(error));
    return error;
  }
  assert.fail('the call must reject');
}

// ---------------------------------------------------------------------------------------------
// FIX-BUNDLES
// ---------------------------------------------------------------------------------------------

const PARAMETERS_SCHEMA = { type: 'object', additionalProperties: false, required: ['subject'], properties: { subject: { type: 'string' } } };
const PROMPT = 'Describe $${subject}$$.';
const PARAMETERIZED = { 'prompt.md': PROMPT, 'parameters.schema.json': PARAMETERS_SCHEMA };
const TOOL = { name: 'read_record', description: 'Read one record.', inputSchema: '{"type":"object"}' };

const SPLIT: Bundles = {
  split: {
    ...PARAMETERIZED,
    'variants.json': {
      schema: VARIANTS_V2,
      default: 'base',
      variants: { base: {}, alt: { model: 'haiku' }, off: { thinking: 'low' }, spare: { model: 'opus' } },
      policy: { type: 'split', weights: { base: 3, alt: 1, off: 0 } },
    },
  },
};

// ---------------------------------------------------------------------------------------------
// WI-0076_REQ_001: the digest a completeRequest call records
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0076-10000000_TC-DIGEST-EQUALS-RECORD
test('WI-0076-10000000_TC-DIGEST-EQUALS-RECORD gives the recorded digest of a request with and without a variants file', async () => {
  await withBundles({
    plain: PARAMETERIZED,
    varied: {
      ...PARAMETERIZED,
      'prompt.system.md': 'Be exact about $${subject}$$.',
      'outputSchema.json': { type: 'object', title: 'base' },
      'other.prompt.md': 'Summarize $${subject}$$.',
      'other.prompt.system.md': 'Be brief about $${subject}$$.',
      'other.outputSchema.json': { type: 'object', title: 'other' },
      'variants.json': {
        schema: VARIANTS_V2,
        default: 'base',
        variants: {
          base: {},
          other: { promptFile: 'varied.other.prompt.md', systemPromptFile: 'varied.other.prompt.system.md', outputSchemaFile: 'varied.other.outputSchema.json' },
        },
        policy: { type: 'fixed' },
      },
    },
  }, async ({ requests: requestsDirectory }) => {
    await assertRecordedDigest({ requestName: 'plain', requestsDirectory }, 'without a variants file');
    const base = await assertRecordedDigest({ requestName: 'varied', requestsDirectory }, 'the default variant');
    const other = await assertRecordedDigest({ requestName: 'varied', requestsDirectory, variant: 'other' }, 'a variant that is not the default');
    assert.notEqual(other, base);
  });
});

// SDLC-TEST-CASE: WI-0076-10000000_TC-DIGEST-HASHED-INPUTS
test('WI-0076-10000000_TC-DIGEST-HASHED-INPUTS hashes the task schema, attempt limits, tools, caller settings and the request configurationRoot names', async () => {
  await withBundles({
    tasked: {
      'task.json': { topic: '$${subject}$$' },
      'taskSchema.json': { type: 'object', required: ['topic'] },
      'parameters.schema.json': PARAMETERS_SCHEMA,
    },
    limited: { ...PARAMETERIZED, 'defaults.json': { maxProviderRetries: 2 } },
    tooled: {
      ...PARAMETERIZED,
      'outputSchema.json': { type: 'object' },
      'defaults.json': { provider: 'claude', model: 'sonnet', thinking: 'high', maxFailedAttempts: 2, maxIterations: 2, maxProviderRetries: 1, maxCorrectionRounds: 1 },
      'variants.json': {
        schema: VARIANTS_V3,
        default: 'tools',
        variants: {
          tools: {
            provider: 'claude',
            model: 'opus',
            thinking: 'medium',
            tools: [TOOL],
            limits: { maxToolRounds: 2, maxToolCalls: 4, maxFailedAttempts: 4, maxIterations: 4, maxProviderRetries: 3, maxCorrectionRounds: 3 },
          },
        },
        policy: { type: 'fixed' },
      },
    },
  }, async ({ root, requests: requestsDirectory }) => {
    await assertRecordedDigest({ requestName: 'tasked', requestsDirectory }, 'a task schema');
    await assertRecordedDigest({ requestName: 'limited', requestsDirectory }, 'an attempt limit of defaults.json');
    const tooled = await assertRecordedDigest({ requestName: 'tooled', requestsDirectory }, 'a variant with tools and limits');
    const settings = { provider: 'openrouter', model: 'openai/gpt-5-nano', thinking: 'low', maxFailedAttempts: 5, maxIterations: 5, maxProviderRetries: 6, maxCorrectionRounds: 6 } as const;
    const overridden = await assertRecordedDigest({ requestName: 'tooled', requestsDirectory, settings }, 'caller settings');
    assert.notEqual(overridden, tooled);

    // A request that only the application configuration below configurationRoot names: the configuration of
    // LLM_CONFIG, which wins over it, names no directory here.
    const applicationRequests = join(root, 'application-requests');
    const configurationRoot = join(root, 'application');
    await writeBundles(applicationRequests, { elsewhere: PARAMETERIZED });
    await mkdir(join(configurationRoot, '.config'), { recursive: true });
    await writeFile(join(configurationRoot, '.config', 'config.json'), JSON.stringify({ requestsDirectory: applicationRequests }));
    await writeFile(join(root, 'config.json'), '{}');
    await assertRecordedDigest({ requestName: 'elsewhere', configurationRoot }, 'configurationRoot without requestsDirectory');
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0076_REQ_002: no parameters, no run
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0076-10000000_TC-NO-PARAMETERS-NO-RUN
test('WI-0076-10000000_TC-NO-PARAMETERS-NO-RUN runs no validation function and no provider and records nothing', async () => {
  const rejecting = { ...PARAMETERS_SCHEMA, 'x-llm-req-parameter': { validation: { function: "() => 'no value is valid'" } } };
  await withBundles({ guarded: { 'prompt.md': PROMPT, 'parameters.schema.json': rejecting } }, async ({ requests: requestsDirectory, log, runs }) => {
    // The control: the validation function is live, and a call that runs it fails.
    await assert.rejects(() => complete({ requestName: 'guarded', requestsDirectory, parameters: PARAMETERS }), ParameterValidationFailure);

    for (const settings of [undefined, { provider: 'nobody' }]) {
      const result = await resolveRequestVariantDigests({ requestName: 'guarded', requestsDirectory, ...(settings === undefined ? {} : { settings }) });
      assert.deepStrictEqual(Object.keys(result), ['digest']);
      assert.ok('digest' in result);
      assert.match(result.digest, DIGEST);
    }
    assert.equal(await readFile(log, 'utf8').catch(() => ''), '', 'the claude CLI is never started');
    assert.deepStrictEqual(await readdir(runs).catch(() => []), [], 'the configured run store holds no record');
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0076_REQ_003: split policies
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0076-10000000_TC-SPLIT-LISTS-VARIANTS
test('WI-0076-10000000_TC-SPLIT-LISTS-VARIANTS lists every variant a split policy can select, with digest and weight', async () => {
  await withBundles(SPLIT, async ({ requests: requestsDirectory }) => {
    const expected = async (settings?: Options['settings']) => {
      const entries = [];
      for (const [name, weight] of [['alt', 1], ['base', 3]] as const) {
        entries.push({ name, weight, digest: await recordedDigest({ requestName: 'split', requestsDirectory, variant: name, ...(settings === undefined ? {} : { settings }) }) });
      }
      return entries;
    };
    const options = { requestName: 'split', requestsDirectory };
    const plain = await resolveRequestVariantDigests(options);
    assert.deepStrictEqual(listed(plain), await expected());
    assert.deepStrictEqual(await resolveRequestVariantDigests(options), plain, 'a second call gives the same result');

    const settings = { model: 'a-model-no-variant-has', maxProviderRetries: 4 };
    const overridden = listed(await resolveRequestVariantDigests({ ...options, settings }));
    assert.deepStrictEqual(overridden, await expected(settings));
    for (const [index, entry] of overridden.entries()) assert.notEqual(entry.digest, listed(plain)[index]!.digest, entry.name);
  });
});

// SDLC-TEST-CASE: WI-0076-10000000_TC-SPLIT-EXPLICIT-VARIANT
test('WI-0076-10000000_TC-SPLIT-EXPLICIT-VARIANT gives one digest for an explicit variant of a split request, also one of weight 0', async () => {
  await withBundles(SPLIT, async ({ requests: requestsDirectory }) => {
    for (const variant of ['alt', 'off']) await assertRecordedDigest({ requestName: 'split', requestsDirectory, variant }, variant);
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0076_REQ_004: resolution errors
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0076-10000000_TC-RESOLUTION-ERRORS
test('WI-0076-10000000_TC-RESOLUTION-ERRORS rejects a request that cannot be resolved as completeRequest does', async () => {
  await withBundles({
    plain: PARAMETERIZED,
    broken: { ...PARAMETERIZED, 'variants.json': { schema: VARIANTS_V2, default: 'base', variants: { base: {} } } },
    ghost: { ...PARAMETERIZED, 'variants.json': { schema: VARIANTS_V2, default: 'base', variants: { base: {} }, policy: { type: 'split', weights: { base: 1, phantom: 1 } } } },
    declared: { ...PARAMETERIZED, 'variants.json': { schema: VARIANTS_V2, default: 'base', variants: { base: {} }, policy: { type: 'fixed' } } },
  }, async () => {
    const situations: readonly (readonly [string, Options])[] = [
      ['a request no directory holds', { requestName: 'absent' }],
      ['a variants file that does not satisfy its schema', { requestName: 'broken' }],
      ['a split policy over an undeclared variant', { requestName: 'ghost' }],
      ['an undeclared variant', { requestName: 'declared', variant: 'nobody' }],
      ['a variant of a request without a variants file', { requestName: 'plain', variant: 'base' }],
    ];
    for (const [label, options] of situations) {
      const expected = await rejection(() => complete(options));
      const actual = await rejection(() => resolveRequestVariantDigests(options));
      assert.deepStrictEqual(
        { code: actual.code, phase: actual.phase, message: actual.message },
        { code: expected.code, phase: expected.phase, message: expected.message },
        label,
      );
    }
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0076_REQ_005: documentation
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0076-10000000_TC-DOCUMENTATION
test('WI-0076-10000000_TC-DOCUMENTATION lists the export as experimental and describes it', async () => {
  const readme = await readFile(join(repositoryRoot, 'README.md'), 'utf8');
  const api = /^## Library API$(.*?)^## /msu.exec(readme)?.[1] ?? '';
  const stable = /^### Stable exports$(.*?)^### /msu.exec(api)?.[1] ?? '';
  const experimental = /^### Experimental exports$(.*)/msu.exec(api)?.[1] ?? '';
  assert.ok(stable.includes('`completeRequest`'), 'the stable list is read');
  for (const name of ['resolveRequestVariantDigests', 'RequestVariantDigests']) {
    assert.ok(experimental.includes(`\`${name}\``), `${name} is listed as experimental`);
    assert.ok(!stable.includes(`\`${name}\``), `${name} is not listed as stable`);
  }
  assert.ok((await readFile(join(repositoryRoot, 'docs/library.md'), 'utf8')).includes('resolveRequestVariantDigests'));
});
