import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { LlmFailure } from '../src/errors.js';
import { completeRequest, resolveRequestVariant } from '../src/request.js';
import { variantDigest, type VariantInputs } from '../src/variant.js';
import type { RunRecord } from '../src/run-record.js';
import type { LlmProvider, ProviderCompletionRequest } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const VARIANTS_ID = 'https://schemas.handschuh.dev/llm/request-variants/v1';
const V1_ID = 'https://schemas.handschuh.dev/llm/variant/v1';
const V2_ID = 'https://schemas.handschuh.dev/llm/variant/v2';

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

const TOOL = { name: 'lookup', description: 'Look one record up.', inputSchema: JSON.stringify({ type: 'object' }) };
const LIMITS = { maxFailedAttempts: 1, maxIterations: 2, maxToolRounds: 4, maxToolCalls: 16 };
const ALT_OUTPUT_SCHEMA = { type: 'object', required: ['alt'], properties: { alt: { type: 'string', description: 'Alt for $${audience}$$.' } } };

/** The declaration of the `report` bundle: `base` has no override, `alt` has all eight, `brief` keeps the provider. */
function variantsFile(defaultName: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: VARIANTS_ID,
    default: defaultName,
    variants: {
      base: {},
      alt: {
        promptFile: 'report.alt.prompt.md',
        systemPromptFile: 'report.alt.system.md',
        outputSchemaFile: 'report.alt.outputSchema.json',
        provider: 'openrouter',
        model: 'openai/gpt-5-nano',
        thinking: 'low',
        tools: [TOOL],
        limits: LIMITS,
      },
      brief: { model: 'haiku', thinking: 'low' },
    },
    ...extra,
  };
}

const REPORT_FILES = {
  'prompt.md': 'Prepare a report for $${audience}$$.',
  'prompt.system.md': 'Be exact about $${audience}$$.',
  'outputSchema.json': { type: 'object', required: ['report'], properties: { report: { type: 'string', description: 'For $${audience}$$.' } } },
  'defaults.json': { model: 'sonnet', thinking: 'high', parameters: { audience: 'engineering' } },
  'parameters.schema.json': { type: 'object', additionalProperties: false, properties: { audience: { type: 'string' } } },
  'alt.prompt.md': 'Alt report for $${audience}$$.',
  'alt.system.md': 'Alt system for $${audience}$$.',
  'alt.outputSchema.json': ALT_OUTPUT_SCHEMA,
};

/** FIX-VARIANT-BUNDLES: `report` with its variants file, and `report-plain` with the same assets and none. */
const BUNDLES: Bundles = {
  report: { ...REPORT_FILES, 'variants.json': variantsFile('base') },
  'report-plain': { ...REPORT_FILES },
  task: {
    'task.json': { operation: 'describe', topic: '$${topic}$$' },
    'taskSchema.json': { type: 'object', required: ['operation'], properties: { operation: { type: 'string' }, topic: { type: 'string' } } },
    'defaults.json': { parameters: { topic: 'glaciers' } },
    'parameters.schema.json': { type: 'object', additionalProperties: false, properties: { topic: { type: 'string' } } },
    'alt.task.json': { operation: 'summarize', topic: '$${topic}$$' },
    'variants.json': { schema: VARIANTS_ID, default: 'base', variants: { base: {}, alt: { promptFile: 'task.alt.task.json' } } },
  },
};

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
 * FIX-VARIANT-BUNDLES and FIX-FAKE-CLAUDE: bundles in a temporary request directory selected through LLM_CONFIG and a
 * temporary HOME, the fake claude CLI with its invocation log, and a temporary run store root. The environment is
 * restored and the directory removed, also when the operation fails.
 */
async function withBundles<T>(bundles: Bundles, operation: (fixture: Fixture) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-request-variants-'));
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
  validations = 0;

  async validate() {
    this.validations += 1;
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
  assert.equal(output.stderr, '', 'a dry-run writes nothing to stderr');
  assert.equal(output.exitCode, 0);
  return JSON.parse(output.stdout) as Record<string, any>;
}

function memberInputs(document: Record<string, any>): VariantInputs {
  const { schema: _schema, digest: _digest, name: _name, ...inputs } = document;
  return inputs as VariantInputs;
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
// WI-0038_REQ_001: the variants file
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0038-10000000_TC-VARIANT-OVERRIDES
test('WI-0038-10000000_TC-VARIANT-OVERRIDES a chosen variant\'s overrides reach the provider request, explicit settings still win, and an empty variant asks as the bundle does', async () => {
  await withBundles(BUNDLES, async ({ requests }) => {
    const store = new RecordingStore();
    const ask = async (requestName: string, extra: Record<string, unknown> = {}) => {
      const provider = new CapturingProvider();
      await completeRequest({ requestName, requestsDirectory: requests, parameters: { audience: 'finance' }, provider, runStore: store, ...extra });
      assert.equal(provider.requests.length, 1, `${requestName} makes exactly one provider call`);
      return provider.requests[0]!;
    };

    const alt = await ask('report', { variant: 'alt' });
    assert.equal(alt.task, 'Alt report for finance.');
    assert.equal(alt.systemPrompt, 'Alt system for finance.');
    assert.deepEqual(alt.outputSchema, { type: 'object', required: ['alt'], properties: { alt: { type: 'string', description: 'Alt for finance.' } } });
    assert.equal(alt.provider, 'openrouter');
    assert.equal(alt.model, 'openai/gpt-5-nano');
    assert.equal(alt.thinking, 'low');
    assert.deepEqual(alt.toolOptions, { tools: [TOOL], autoInvoke: false, maxRounds: 4, maxCalls: 16 });

    const explicit = await ask('report', { variant: 'alt', settings: { model: 'explicit/model' } });
    assert.equal(explicit.model, 'explicit/model', 'the caller\'s explicit settings win over the variant');
    assert.equal(explicit.provider, 'openrouter');
    assert.equal(explicit.thinking, 'low');
    assert.equal(explicit.task, 'Alt report for finance.');

    const base = await ask('report', { variant: 'base' });
    assert.deepEqual(base, await ask('report-plain'), 'an empty variant asks as the same bundle without a variants file');
    assert.equal('toolOptions' in base, false);
    assert.equal(base.task, 'Prepare a report for finance.');

    const task = await ask('task', { variant: 'alt', parameters: { topic: 'volcanoes' } });
    assert.deepEqual(task.task, { operation: 'summarize', topic: 'volcanoes' }, 'a promptFile of a task.json bundle is the parsed task object');
    assert.deepEqual((await ask('task', { parameters: { topic: 'volcanoes' } })).task, { operation: 'describe', topic: 'volcanoes' });
  });
});

const INVALID_FILES = {
  'undefined-member': variantsFile('base', { variants: { base: { temperature: 0.2 } } }),
  'undeclared-default': variantsFile('ghost'),
  'missing-file': { schema: VARIANTS_ID, default: 'base', variants: { base: { promptFile: 'invalid.missing.prompt.md' } } },
  'path-separator': { schema: VARIANTS_ID, default: 'base', variants: { base: { promptFile: '../invalid.prompt.md' } } },
} as const;

// SDLC-TEST-CASE: WI-0038-10000000_TC-VARIANTS-FILE-INVALID
test('WI-0038-10000000_TC-VARIANTS-FILE-INVALID an invalid variants file fails as a configuration_error before any provider call', async () => {
  const bundles: Bundles = Object.fromEntries(Object.entries(INVALID_FILES).map(([name, file]) => [
    name, { 'prompt.md': 'Report.', 'variants.json': file },
  ]));
  await withBundles(bundles, async ({ requests, log }) => {
    for (const name of Object.keys(INVALID_FILES)) {
      const provider = new CapturingProvider();
      await configurationFailure(() => completeRequest({ requestName: name, requestsDirectory: requests, provider, runStore: new RecordingStore() }));
      assert.equal(provider.requests.length, 0, `${name}: the provider's complete is not called`);
      assert.equal(provider.validations, 0, `${name}: the provider is not validated`);
      assertConfigurationError(await run(['req', name]), name);
      assert.equal(await invocations(log), 0, `${name}: the fake claude CLI is not invoked`);
    }
  });
});

// SDLC-TEST-CASE: WI-0038-10000000_TC-REQUEST-VARIANTS-SCHEMA
test('WI-0038-10000000_TC-REQUEST-VARIANTS-SCHEMA request-variants/v1 accepts its examples and rejects its negative examples', async () => {
  const { schema, validate } = await compiled('schemas/request-variants/v1/request-variants.schema.json');
  assert.equal(schema.$id, VARIANTS_ID);
  assert.equal(schema.additionalProperties, false, 'closed at the file level');
  assert.equal(schema.$defs.Variant.additionalProperties, false, 'closed at the variant level');
  assert.equal(schema.$defs.Variant.properties.limits.additionalProperties, false, 'closed at the limits level');
  assert.ok(schema.examples.length >= 2);
  for (const example of schema.examples) assert.equal(validate(example), true, JSON.stringify(validate.errors));
  for (const file of [BUNDLES.report!['variants.json'], BUNDLES.task!['variants.json'], variantsFile('alt')]) {
    assert.equal(validate(file), true, JSON.stringify(validate.errors));
  }
  const negatives = schema['x-negativeExamples'] as Array<{ name: string; data: unknown }>;
  for (const negative of negatives) assert.equal(validate(negative.data), false, `${negative.name} must fail`);
  const names = negatives.map((negative) => negative.name);
  for (const required of ['missing-default', 'undefined-variant-member', 'prompt-file-with-path-separator']) {
    assert.ok(names.includes(required), `x-negativeExamples holds ${required}`);
  }
  const withPromptFile = (promptFile: string) => ({ schema: VARIANTS_ID, default: 'base', variants: { base: { promptFile } } });
  for (const file of ['dir/file.md', 'dir\\file.md', '..', '.', '']) assert.equal(validate(withPromptFile(file)), false, `promptFile '${file}' must fail`);
  assert.equal(validate(withPromptFile('report.alt.prompt.md')), true);
});

// ---------------------------------------------------------------------------------------------
// WI-0038_REQ_002: variant selection
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0038-10000000_TC-DEFAULT-AND-EXPLICIT-CHOICE
test('WI-0038-10000000_TC-DEFAULT-AND-EXPLICIT-CHOICE without a choice the default variant applies, and an explicit choice selects another, in the library and the CLI', async () => {
  const bundle = { ...REPORT_FILES, 'variants.json': { schema: VARIANTS_ID, default: 'alt', variants: { base: { model: 'opus' }, alt: { model: 'haiku' } } } };
  await withBundles({ 'report-default-alt': bundle }, async ({ requests, log }) => {
    const modelOf = async (extra: Record<string, unknown>) => {
      const provider = new CapturingProvider();
      await completeRequest({ requestName: 'report-default-alt', requestsDirectory: requests, provider, runStore: new RecordingStore(), ...extra });
      return provider.requests[0]!.model;
    };
    assert.equal(await modelOf({}), 'haiku', 'without a choice the default variant is used');
    assert.equal(await modelOf({ variant: 'base' }), 'opus');
    assert.equal(await modelOf({ variant: 'alt' }), 'haiku');

    const plain = printed(await run(['req', 'report-default-alt', '--dry-run']));
    assert.deepEqual([plain.name, plain.model], ['alt', 'haiku']);
    const chosen = printed(await run(['req', 'report-default-alt', '--dry-run', '--variant', 'base']));
    assert.deepEqual([chosen.name, chosen.model], ['base', 'opus']);
    const equals = printed(await run(['req', 'report-default-alt', '--variant=base', '--dry-run']));
    assert.deepEqual([equals.name, equals.model], ['base', 'opus']);
    assert.equal(await invocations(log), 0);
  });
});

// SDLC-TEST-CASE: WI-0038-10000000_TC-UNKNOWN-VARIANT
test('WI-0038-10000000_TC-UNKNOWN-VARIANT an unknown variant name is a configuration_error naming the declared variants, and --variant needs one value', async () => {
  await withBundles(BUNDLES, async ({ requests, log }) => {
    const provider = new CapturingProvider();
    const failure = await configurationFailure(() => completeRequest({ requestName: 'report', requestsDirectory: requests, variant: 'missing', provider, runStore: new RecordingStore() }));
    for (const name of ['missing', 'base', 'alt', 'brief']) assert.ok(failure.message.includes(name), `the message names ${name}: ${failure.message}`);
    const plain = await configurationFailure(() => completeRequest({ requestName: 'report-plain', requestsDirectory: requests, variant: 'base', provider, runStore: new RecordingStore() }));
    assert.match(plain.message, /declares no variants/u);
    assert.equal(provider.requests.length, 0);
    assert.equal(provider.validations, 0);

    const message = assertConfigurationError(await run(['req', 'report', '--variant', 'missing']), 'an unknown variant');
    for (const name of ['missing', 'base', 'alt', 'brief']) assert.ok(message.includes(name), `the error names ${name}: ${message}`);
    assertConfigurationError(await run(['req', 'report', '--dry-run', '--variant', 'missing']), 'an unknown variant of a dry-run');
    assertConfigurationError(await run(['req', 'report-plain', '--variant', 'base']), 'a variant of a bundle without a variants file');
    assert.equal((await run(['req', 'report', '--variant'])).exitCode, 2);
    assert.equal((await run(['req', 'report', '--variant='])).exitCode, 2);
    assert.equal((await run(['req', 'report', '--variant', '--dry-run'])).exitCode, 2, 'an option is not a variant name');
    assert.equal((await run(['req', 'report', '--variant', 'base', '--variant', 'alt'])).exitCode, 2);
    assert.equal(await invocations(log), 0, 'the fake claude CLI is not invoked');
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0038_REQ_003: the variant/v2 dry-run document
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0038-10000000_TC-DRY-RUN-NAMED-VARIANT
test('WI-0038-10000000_TC-DRY-RUN-NAMED-VARIANT --dry-run prints the chosen variant as variant/v2 with its name and digest; the name is not hashed', async () => {
  const v2 = await compiled('schemas/variant/v2/variant.schema.json');
  await withBundles(BUNDLES, async ({ log }) => {
    const alt = printed(await run(['req', 'report', '--dry-run', '--variant', 'alt', '--p-audience', 'finance']));
    assert.equal(v2.validate(alt), true, JSON.stringify(v2.validate.errors));
    assert.equal(alt.schema, V2_ID);
    assert.equal(alt.name, 'alt');
    assert.equal(alt.promptTemplate, REPORT_FILES['alt.prompt.md'], 'the placeholder is not substituted');
    assert.equal(alt.systemPrompt, REPORT_FILES['alt.system.md']);
    assert.deepEqual(alt.outputSchema, ALT_OUTPUT_SCHEMA);
    assert.deepEqual([alt.provider, alt.model, alt.thinking], ['openrouter', 'openai/gpt-5-nano', 'low']);
    assert.deepEqual(alt.tools, [TOOL]);
    assert.deepEqual(alt.limits, LIMITS);
    assert.equal(alt.digest, variantDigest(memberInputs(alt)));
    assert.doesNotMatch(JSON.stringify(alt), /finance/u);

    const base = printed(await run(['req', 'report', '--dry-run', '--variant', 'base']));
    const plain = printed(await run(['req', 'report-plain', '--dry-run']));
    assert.equal(v2.validate(base), true, JSON.stringify(v2.validate.errors));
    assert.equal(base.schema, V2_ID);
    assert.equal(base.name, 'base');
    assert.notEqual(base.digest, alt.digest);
    assert.equal(plain.schema, V1_ID);
    assert.equal('name' in plain, false);
    assert.equal(base.digest, plain.digest, 'the name is not hashed');
    assert.equal(base.digest, variantDigest(memberInputs(base)));
    assert.deepEqual(memberInputs(base), memberInputs(plain));
    assert.equal(await invocations(log), 0, 'a dry-run calls no provider');
  });
});

// SDLC-TEST-CASE: WI-0038-10000000_TC-VARIANT-V2-SCHEMA
test('WI-0038-10000000_TC-VARIANT-V2-SCHEMA variant/v2 requires name and stays closed', async () => {
  const v1 = await compiled('schemas/variant/v1/variant.schema.json');
  const v2 = await compiled('schemas/variant/v2/variant.schema.json');
  assert.equal(v2.schema.$id, V2_ID);
  assert.deepEqual([...v2.schema.required].sort(), [...v1.schema.required, 'name'].sort());
  assert.equal(v2.schema.additionalProperties, false);
  assert.deepEqual(Object.keys(v2.schema.properties).sort(), Object.keys(v1.schema.properties).concat('name').sort());
  assert.ok(v2.schema.examples.length >= 1);
  for (const example of v2.schema.examples) assert.equal(v2.validate(example), true, JSON.stringify(v2.validate.errors));
  const negatives = v2.schema['x-negativeExamples'] as Array<{ name: string; data: unknown }>;
  for (const negative of negatives) assert.equal(v2.validate(negative.data), false, `${negative.name} must fail`);
  for (const required of ['missing-name', 'extra-member', 'v1-identifier']) {
    assert.ok(negatives.some((negative) => negative.name === required), `x-negativeExamples holds ${required}`);
  }
  for (const example of v1.schema.examples) assert.equal(v2.validate(example), false, 'a variant/v1 document is not a variant/v2 document');
});

// ---------------------------------------------------------------------------------------------
// WI-0038_REQ_004: the run record
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0038-10000000_TC-RUN-RECORD-VARIANT-NAME
test('WI-0038-10000000_TC-RUN-RECORD-VARIANT-NAME the run record carries the chosen variant\'s name and dry-run digest; a bundle without a variants file records no name', async () => {
  const runRecord = await compiled('schemas/run-record/v1/run-record.schema.json');
  const runRecordV2 = await compiled('schemas/run-record/v2/run-record.schema.json');
  await withBundles(BUNDLES, async ({ requests, log, runs }) => {
    const store = new RecordingStore();
    const ask = async (requestName: string, extra: Record<string, unknown>) => {
      const options = { requestName, requestsDirectory: requests, parameters: { audience: 'finance' }, ...extra };
      const before = store.records.length;
      await completeRequest({ ...options, provider: new CapturingProvider(), runStore: store });
      assert.equal(store.records.length, before + 1, `${requestName} appends exactly one record`);
      const record = store.records.at(-1)!;
      // A bundle with a variants file records a run-record/v2 document; one without records run-record/v1.
      const schema = requestName === 'report' ? runRecordV2 : runRecord;
      assert.equal(schema.validate(record), true, JSON.stringify(schema.validate.errors));
      return { record, dryRun: await resolveRequestVariant(options) };
    };

    const alt = await ask('report', { variant: 'alt' });
    assert.deepEqual(alt.record.variant, { digest: alt.dryRun.digest, name: 'alt', selection: 'explicit' });
    const unchosen = await ask('report', {});
    assert.deepEqual(unchosen.record.variant, { digest: unchosen.dryRun.digest, name: 'base', selection: 'fixed' }, 'the default variant is named too');
    assert.notEqual(unchosen.dryRun.digest, alt.dryRun.digest);
    const plain = await ask('report-plain', {});
    assert.deepEqual(plain.record.variant, { digest: plain.dryRun.digest });
    assert.equal('name' in plain.record.variant!, false);

    const before = (await recordsUnder(runs)).length;
    const output = await run(['req', 'report', '--variant', 'brief']);
    assert.equal(output.exitCode, 0, output.stderr);
    assert.equal(await invocations(log), 1);
    const after = await recordsUnder(runs);
    assert.equal(after.length, before + 1, 'the CLI run adds exactly one record');
    assert.equal(after.at(-1)!.variant?.name, 'brief');
    assert.equal(runRecordV2.validate(after.at(-1)), true, JSON.stringify(runRecordV2.validate.errors));
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0038_REQ_005: documentation and usage lines
// ---------------------------------------------------------------------------------------------

/** The text of one `## ` section: from its heading to the next `## ` heading. */
function section(document: string, heading: (title: string) => boolean): string {
  const lines = document.split('\n');
  const start = lines.findIndex((line) => line.startsWith('## ') && heading(line.slice(3)));
  assert.notEqual(start, -1, 'the section exists');
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

// SDLC-TEST-CASE: WI-0038-10000000_TC-DOCUMENTATION
test('WI-0038-10000000_TC-DOCUMENTATION README.md, SKILL.md and requests/README.md describe variants', async () => {
  const [readme, skill, contract] = await Promise.all(['README.md', 'SKILL.md', 'requests/README.md'].map((path) => readFile(join(repositoryRoot, path), 'utf8')));
  const common = ['variants.json', 'schemas/request-variants/v1/request-variants.schema.json', '--variant', 'schemas/variant/v2/variant.schema.json', 'variant.name'];
  for (const [name, text] of [['README.md', readme!], ['SKILL.md', skill!]] as const) {
    for (const term of common) assert.ok(text.includes(term), `${name} names ${term}`);
  }
  assert.ok(readme!.includes('CompleteRequestOptions.variant'), 'README.md names CompleteRequestOptions.variant');

  assert.ok(section(contract!, (title) => title === 'Request bundle layout').includes('<request-name>.variants.json'), 'the bundle layout lists the variants file');
  const assets = section(contract!, (title) => title === 'Asset mapping and optionality');
  assert.ok(assets.split('\n').some((line) => line.startsWith('| `<request-name>.variants.json` |')), 'the asset table has a row for the variants file');
  const cliForm = contract!.split('\n').find((line) => line.startsWith('llm req <request-name> '));
  assert.ok(cliForm?.includes('[--variant <variant>]'), 'the CLI form shows --variant');
  const options = contract!.match(/interface CompleteRequestOptions \{\n[^]*?\n\}/u)?.[0];
  assert.ok(options && /\bvariant\??:/u.test(options), 'the CompleteRequestOptions block shows variant');
  const variants = section(contract!, (title) => /variant/iu.test(title));
  for (const term of ['default', '--variant', 'CompleteRequestOptions.variant', 'configuration_error', 'variant/v2', 'variant.name']) {
    assert.ok(variants.includes(term), `the variants section names ${term}`);
  }
});

// SDLC-TEST-CASE: WI-0038-10000000_TC-USAGE-LINES
test('WI-0038-10000000_TC-USAGE-LINES the llm req usage lines of llm --help and llm req -h name --variant before --debug and --dry-run', async () => {
  await withBundles({ report: { 'prompt.md': 'Report.' } }, async () => {
    for (const args of [['--help'], ['req', '-h']]) {
      const output = await run(args);
      assert.equal(output.exitCode, 0);
      const line = output.stdout.split('\n').find((entry) => entry.includes('llm req <request-name> [--parameters'));
      assert.ok(line, `${args.join(' ')} prints the usage line`);
      assert.ok(line.endsWith('[--variant <variant>] [--debug] [--dry-run]'), `${args.join(' ')} prints: ${line}`);
    }
  });
});
