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
import { variantDigest, type VariantInputs } from '../src/index.js';
import { completeRequest } from '../src/request.js';
import type { RunRecord } from '../src/run-record.js';
import type { LlmProvider, ProviderCompletionRequest } from '../src/types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const VARIANTS_ID = 'https://schemas.handschuh.dev/llm/request-variants/v1';
const V1_ID = 'https://schemas.handschuh.dev/llm/variant/v1';
const V2_ID = 'https://schemas.handschuh.dev/llm/variant/v2';
const V3_ID = 'https://schemas.handschuh.dev/llm/variant/v3';

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

/** Bundle name to its files; a string is written as is, anything else as JSON. */
type Bundles = Readonly<Record<string, Readonly<Record<string, string | object>>>>;

interface Fixture {
  readonly requests: string;
  /** The log of the fake claude CLI: one line per invocation. */
  readonly log: string;
}

/**
 * FIX-REQUEST-DIRECTORY: bundles in a temporary request directory selected through a config.json in a temporary
 * LLM_CONFIG and HOME, with the fake claude CLI and its invocation log. The environment is restored and the directory
 * removed, also when the operation fails.
 */
async function withBundles<T>(bundles: Bundles, operation: (fixture: Fixture) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-variant-coverage-'));
  const requests = join(root, 'requests');
  const log = join(root, 'invocations.jsonl');
  const overrides: Record<string, string> = {
    LLM_CONFIG: root,
    HOME: root,
    LLM_CLAUDE_EXECUTABLE: FAKE,
    FAKE_CLAUDE_RESPONSES: join(root, 'responses.json'),
    FAKE_CLAUDE_LOG: log,
    LLM_RUN_STORE: 'jsonl',
    LLM_RUN_STORE_ROOT: join(root, 'runs'),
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
    await writeFile(overrides.FAKE_CLAUDE_RESPONSES!, JSON.stringify([]));
    Object.assign(process.env, overrides);
    return await operation({ requests, log });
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

/** The document `llm req <args> --dry-run` prints, after it exited 0 with nothing on stderr. */
async function dryRun(...args: readonly string[]): Promise<Record<string, any>> {
  const output = await run(['req', ...args, '--dry-run']);
  assert.equal(output.stderr, '');
  assert.equal(output.exitCode, 0, output.stdout);
  return JSON.parse(output.stdout) as Record<string, any>;
}

/** FIX-RECORDING-PROVIDER-AND-STORE, the provider: records each request it receives and returns a fixed answer. */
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

/** FIX-RECORDING-PROVIDER-AND-STORE, the store: keeps what completeRequest appends. */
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

/** One `completeRequest` call with its own provider and store. */
async function ask(requestName: string, parameters?: Record<string, string>) {
  const provider = new CapturingProvider();
  const runStore = new RecordingStore();
  await completeRequest({ requestName, provider, runStore, ...(parameters === undefined ? {} : { parameters }) });
  return { requests: provider.requests, records: runStore.records };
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

/** The variant inputs a printed document holds: everything but its schema, digest and name. */
function printedInputs(document: Record<string, unknown>): VariantInputs {
  const { schema: _schema, digest: _digest, name: _name, ...inputs } = document;
  return inputs as unknown as VariantInputs;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

const INPUTS: VariantInputs = {
  promptTemplate: 'Describe $${topic}$$.',
  systemPrompt: 'Be brief.',
  outputSchema: null,
  provider: 'claude',
  model: 'sonnet',
  thinking: 'high',
  tools: [],
  limits: { maxFailedAttempts: 3, maxIterations: 3, maxToolRounds: null, maxToolCalls: null },
};
const TASK_SCHEMA = { type: 'string', minLength: 1 };

// The canonical text, written by hand: members sorted by key, no whitespace.
const CANONICAL_HEAD = '{"limits":{"maxFailedAttempts":3,"maxIterations":3,"maxToolCalls":null,"maxToolRounds":null},'
  + '"model":"sonnet","outputSchema":null,"promptTemplate":"Describe $${topic}$$.","provider":"claude","systemPrompt":"Be brief.",';
const CANONICAL_TAIL = '"thinking":"high","tools":[]}';
const NINE_MEMBERS = `${CANONICAL_HEAD}"taskSchema":{"minLength":1,"type":"string"},${CANONICAL_TAIL}`;
const EIGHT_MEMBERS = `${CANONICAL_HEAD}${CANONICAL_TAIL}`;

const AUDIENCE_PARAMETERS = { type: 'object', additionalProperties: false, properties: { audience: { type: 'string' } } };

/** A prompt.md bundle whose task schema holds a placeholder. */
const SCHEMA_BUNDLE = {
  'prompt.md': 'Prepare a report for $${audience}$$.',
  'taskSchema.json': { type: 'string', description: 'A report request for $${audience}$$.' },
  'defaults.json': { parameters: { audience: 'engineering' } },
  'parameters.schema.json': AUDIENCE_PARAMETERS,
};

/** A task.json bundle with a variants file of two variants. */
const TASK_BUNDLE = {
  'task.json': { operation: 'describe' },
  'taskSchema.json': { type: 'object', required: ['operation'], properties: { operation: { type: 'string' } } },
  'variants.json': { schema: VARIANTS_ID, default: 'base', variants: { base: {}, alt: { model: 'haiku' } } },
};

// ---------------------------------------------------------------------------------------------
// WI-0057_REQ_001: the task schema is a variant member
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0057-10000000_TC-DIGEST-TASK-SCHEMA
test('WI-0057-10000000_TC-DIGEST-TASK-SCHEMA variantDigest hashes the task schema as a ninth member of the canonical serialization', () => {
  const digest = variantDigest({ ...INPUTS, taskSchema: TASK_SCHEMA });
  assert.match(digest, /^[0-9a-f]{64}$/u);
  assert.equal(digest, sha256(NINE_MEMBERS));
  assert.equal(variantDigest({ ...INPUTS, taskSchema: { minLength: 1, type: 'string' } }), digest, 'member order does not change the digest');
  assert.notEqual(variantDigest({ ...INPUTS, taskSchema: { type: 'string', minLength: 2 } }), digest, 'a value inside the task schema is hashed');
});

// SDLC-TEST-CASE: WI-0057-10000000_TC-DIGEST-WITHOUT-TASK-SCHEMA
test('WI-0057-10000000_TC-DIGEST-WITHOUT-TASK-SCHEMA an omitted or null task schema keeps the eight-member digest', () => {
  assert.doesNotMatch(EIGHT_MEMBERS, /taskSchema/u);
  assert.equal(variantDigest(INPUTS), sha256(EIGHT_MEMBERS));
  assert.equal(variantDigest({ ...INPUTS, taskSchema: null }), sha256(EIGHT_MEMBERS));
  assert.notEqual(variantDigest({ ...INPUTS, taskSchema: TASK_SCHEMA }), sha256(EIGHT_MEMBERS));
});

// SDLC-TEST-CASE: WI-0057-10000000_TC-DIGEST-CONSISTENT
test('WI-0057-10000000_TC-DIGEST-CONSISTENT the dry-run, the run record and the promotion give a bundle with a task schema the same digest', async () => {
  const other = { ...SCHEMA_BUNDLE, 'taskSchema.json': { type: 'string', description: 'Another task schema.' } };
  await withBundles({ report: SCHEMA_BUNDLE, other, task: TASK_BUNDLE }, async () => {
    const report = await dryRun('report');
    assert.notEqual((await dryRun('other')).digest, report.digest, 'bundles that differ only in taskSchema.json differ in digest');

    const { records } = await ask('report');
    assert.equal(records.length, 1);
    assert.equal(records[0]!.variant?.digest, report.digest);

    const base = await dryRun('task', '--variant', 'base');
    const alt = await dryRun('task', '--variant', 'alt');
    const promotion = await run(['variant', 'promote', 'task', 'alt']);
    assert.equal(promotion.exitCode, 0, promotion.stderr);
    const document = JSON.parse(promotion.stdout) as { before: { digest: string }; after: { digest: string } };
    assert.equal(document.before.digest, base.digest);
    assert.equal(document.after.digest, alt.digest);
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0057_REQ_002: the variant/v3 dry-run document
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0057-10000000_TC-DRY-RUN-V3
test('WI-0057-10000000_TC-DRY-RUN-V3 --dry-run prints variant/v3 with the unsubstituted task schema for a bundle that has one', async () => {
  await withBundles({ report: SCHEMA_BUNDLE, task: TASK_BUNDLE }, async ({ log }) => {
    const v3 = await compiled('schemas/variant/v3/variant.schema.json');
    const first = await dryRun('report', '--p-audience', 'sales');
    const second = await dryRun('report', '--p-audience', 'support');
    assert.deepEqual(second, first, 'parameter values are not part of the variant');
    assert.equal(v3.validate(first), true, JSON.stringify(v3.validate.errors));
    assert.equal(first.schema, V3_ID);
    assert.equal(Object.hasOwn(first, 'name'), false);
    assert.deepEqual(first.taskSchema, SCHEMA_BUNDLE['taskSchema.json']);
    assert.equal(first.digest, variantDigest(printedInputs(first)));

    const named = await dryRun('task', '--variant', 'alt');
    assert.equal(v3.validate(named), true, JSON.stringify(v3.validate.errors));
    assert.equal(named.schema, V3_ID);
    assert.equal(named.name, 'alt');
    assert.deepEqual(named.taskSchema, TASK_BUNDLE['taskSchema.json']);
    assert.equal(named.digest, variantDigest(printedInputs(named)));
    assert.equal(await invocations(log), 0, 'a dry-run calls no provider');
  });
});

// SDLC-TEST-CASE: WI-0057-10000000_TC-DRY-RUN-WITHOUT-TASK-SCHEMA
test('WI-0057-10000000_TC-DRY-RUN-WITHOUT-TASK-SCHEMA a bundle without a task schema keeps variant/v1 and variant/v2', async () => {
  const plain = { 'prompt.md': 'Report.' };
  const named = { ...plain, 'variants.json': { schema: VARIANTS_ID, default: 'base', variants: { base: {} } } };
  await withBundles({ plain, named }, async () => {
    for (const [name, path, id] of [['plain', 'schemas/variant/v1/variant.schema.json', V1_ID], ['named', 'schemas/variant/v2/variant.schema.json', V2_ID]] as const) {
      const schema = await compiled(path);
      const document = await dryRun(name);
      assert.equal(document.schema, id);
      assert.equal(schema.validate(document), true, JSON.stringify(schema.validate.errors));
      assert.equal(Object.hasOwn(document, 'taskSchema'), false);
      assert.equal(document.digest, variantDigest(printedInputs(document)));
    }
  });
});

// SDLC-TEST-CASE: WI-0057-10000000_TC-VARIANT-V3-SCHEMA
test('WI-0057-10000000_TC-VARIANT-V3-SCHEMA variant/v3 requires the task schema, allows name and stays closed', async () => {
  const v1 = await compiled('schemas/variant/v1/variant.schema.json');
  const v3 = await compiled('schemas/variant/v3/variant.schema.json');
  assert.equal(v3.schema.$id, V3_ID);
  assert.deepEqual([...v3.schema.required].sort(), [...v1.schema.required, 'taskSchema'].sort());
  assert.equal(v3.schema.additionalProperties, false);
  assert.deepEqual(Object.keys(v3.schema.properties).sort(), [...Object.keys(v1.schema.properties), 'name', 'taskSchema'].sort());

  const examples = v3.schema.examples as Record<string, unknown>[];
  assert.ok(examples.some((example) => Object.hasOwn(example, 'name')), 'an example with a name');
  assert.ok(examples.some((example) => !Object.hasOwn(example, 'name')), 'an example without a name');
  for (const example of examples) {
    assert.equal(v3.validate(example), true, JSON.stringify(v3.validate.errors));
    assert.equal(example.digest, variantDigest(printedInputs(example)), 'an example carries the digest of its inputs');
  }

  const negatives = v3.schema['x-negativeExamples'] as { name: string; data: unknown }[];
  for (const { name, data } of negatives) assert.equal(v3.validate(data), false, name);
  for (const name of ['missing-task-schema', 'null-task-schema', 'extra-member', 'v2-identifier']) {
    const negative = negatives.find((entry) => entry.name === name);
    assert.ok(negative, `x-negativeExamples has ${name}`);
    v3.validate(negative.data);
    assert.equal(v3.validate.errors?.length, 1, `${name} fails for one reason: ${JSON.stringify(v3.validate.errors)}`);
  }
});

// ---------------------------------------------------------------------------------------------
// WI-0057_REQ_003: the prompt text of a bundle is not a file reference
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0057-10000000_TC-PROMPT-TEXT-SENT-AS-TEXT
test('WI-0057-10000000_TC-PROMPT-TEXT-SENT-AS-TEXT bundle prompt text that names a file is sent as text', async () => {
  const bundles = {
    literal: { 'prompt.md': 'notes.txt', 'prompt.system.md': 'system.txt' },
    placeholder: { 'prompt.md': '$${input}$$', 'parameters.schema.json': { type: 'object', additionalProperties: false, properties: { input: { type: 'string' } } } },
  };
  await withBundles(bundles, async ({ requests }) => {
    const digests: string[] = [];
    for (const content of ['one', 'two']) {
      await writeFile(join(requests, 'literal', 'notes.txt'), content);
      await writeFile(join(requests, 'literal', 'system.txt'), content);
      await writeFile(join(requests, 'placeholder', 'notes.txt'), content);
      const literal = await ask('literal');
      assert.equal(literal.requests.length, 1);
      assert.equal(literal.requests[0]!.task, 'notes.txt');
      assert.equal(literal.requests[0]!.systemPrompt, 'system.txt');
      const substituted = await ask('placeholder', { input: 'notes.txt' });
      assert.equal(substituted.requests.length, 1);
      assert.equal(substituted.requests[0]!.task, 'notes.txt');
      digests.push((await dryRun('literal')).digest);
    }
    assert.equal(digests[1], digests[0]);
  });
});

// SDLC-TEST-CASE: WI-0057-10000000_TC-PROMPT-TEXT-PATH-LIKE
test('WI-0057-10000000_TC-PROMPT-TEXT-PATH-LIKE bundle prompt text that source resolution refuses as a path is sent', async () => {
  const bundles = {
    compare: { 'prompt.md': 'Compare passwords/secrets' },
    rooted: { 'prompt.md': '/review the attached text' },
  };
  await withBundles(bundles, async () => {
    for (const [name, files] of Object.entries(bundles)) {
      const sent = await ask(name);
      assert.equal(sent.requests.length, 1);
      assert.equal(sent.requests[0]!.task, files['prompt.md']);
      assert.equal((await dryRun(name)).promptTemplate, files['prompt.md']);
    }
  });
});

// SDLC-TEST-CASE: WI-0057-10000000_TC-PROMPT-TEXT-EMPTY-SYSTEM
test('WI-0057-10000000_TC-PROMPT-TEXT-EMPTY-SYSTEM an empty system prompt text is sent as the empty text', async () => {
  const bundles = {
    empty: { 'prompt.md': 'Report.', 'prompt.system.md': '' },
    substituted: {
      'prompt.md': 'Report.',
      'prompt.system.md': '$${tone}$$',
      'parameters.schema.json': { type: 'object', additionalProperties: false, properties: { tone: { type: 'string' } } },
    },
  };
  await withBundles(bundles, async () => {
    assert.equal((await ask('empty')).requests[0]!.systemPrompt, '');
    assert.equal((await ask('substituted', { tone: '' })).requests[0]!.systemPrompt, '');
    assert.equal((await dryRun('empty')).systemPrompt, '');
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0057_REQ_004: documentation
// ---------------------------------------------------------------------------------------------

/** Runs of whitespace read as one space. */
function collapsed(text: string): string {
  return text.replace(/\s+/gu, ' ');
}

/** The lines of the first `## ` section whose heading matches, up to the next `## ` heading. */
function section(text: string, heading: (title: string) => boolean): string {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.startsWith('## ') && heading(line.slice(3)));
  assert.ok(start >= 0, 'the section exists');
  const next = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return collapsed(lines.slice(start, next < 0 ? undefined : next).join('\n'));
}

// SDLC-TEST-CASE: WI-0057-10000000_TC-DOCUMENTATION
test('WI-0057-10000000_TC-DOCUMENTATION the documents describe the task schema member, variant/v3 and the prompt text rule', async () => {
  const [reference, readme, skill, contract, decisions] = await Promise.all(['docs/requests.md', 'README.md', 'SKILL.md', 'requests/README.md', 'requests/decisions.md'].map((path) => readFile(join(repositoryRoot, path), 'utf8')));
  for (const [name, text] of [['docs/requests.md', collapsed(reference!)]] as const) {
    for (const term of ['schemas/variant/v3/variant.schema.json', 'taskSchema', 'never read as a file reference']) {
      assert.ok(text.includes(term), `${name} contains ${term}`);
    }
  }
  assert.ok(!collapsed(readme!).includes('the task schema, and input files are not members either'), 'README.md no longer states the gap');
  assert.ok(!collapsed(readme!).includes('have the same digest'), 'README.md no longer states equal digests');
  assert.ok(!collapsed(skill!).includes('and neither is the task schema'), 'SKILL.md no longer states the gap');
  for (const old of ['the task schema, and input files are not members either', 'have the same digest', 'and neither is the task schema']) {
    assert.ok(!collapsed(reference!).includes(old), `docs/requests.md no longer states "${old}"`);
  }

  const lines = contract!.split('\n');
  const start = lines.findIndex((line) => line.startsWith('llm req <request-name> '));
  assert.ok(start >= 0, 'requests/README.md has the llm req CLI form');
  const next = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  assert.ok(lines.slice(start, next < 0 ? undefined : next).join('\n').includes('variant/v3'), 'the --dry-run passage names variant/v3');
  assert.ok(section(contract!, (title) => title.includes('variant')).includes('variant/v3'), 'the variants section names variant/v3');
  assert.ok(section(contract!, (title) => title === 'Asset mapping and optionality').includes('never read as a file reference'), 'the asset section states the prompt text rule');

  const afterD20 = decisions!.slice(decisions!.indexOf('\n## D20') + 1);
  const entries = afterD20.split(/^(?=## )/mu).slice(1);
  assert.ok(
    entries.some((entry) => entry.startsWith('## D') && ['WI-0057', 'taskSchema', 'confirm'].every((term) => entry.includes(term))),
    'requests/decisions.md records the decisions and the confirmation after D20',
  );
});
