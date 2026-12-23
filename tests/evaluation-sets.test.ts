import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { runRecordVersion } from '../src/schema.js';
import { gradeContent } from '../src/eval.js';
import { RunStoreFactory, type RunStore } from '../src/run-store.js';
import type { RunRecord } from '../src/run-record.js';
import type { Signal } from '../src/signal.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = resolve(repositoryRoot, 'tests/fixtures/fake-claude.mjs');
const EVAL_CASE_ID = 'https://schemas.handschuh.dev/llm/eval-case/v1';
const VARIANTS_ID = 'https://schemas.handschuh.dev/llm/request-variants/v1';
const EVAL_USAGE = 'llm eval <request> [--variant <v>]... [--case <id>]...';

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface FakeResponse {
  readonly stdout: unknown;
  readonly exitCode?: number;
}

interface Bundle {
  /** The files `<name>.<suffix>` of the bundle; a string is written as is, anything else as JSON. */
  readonly files: Readonly<Record<string, string | object>>;
  /** The files `<name>.eval/<case-id>.json`; absent for a bundle without an `.eval` directory. */
  readonly cases?: Readonly<Record<string, string | object>>;
}

interface Fixture {
  readonly root: string;
  readonly requests: string;
  readonly runs: string;
  readonly store: RunStore;
  /** The prompts the fake claude CLI received, one per invocation. */
  invocations(): Promise<readonly string[]>;
}

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** FIX-FAKE-CLAUDE: the reply of the claude CLI with a text result and the reporting fields of its envelope. */
function reply(result: string, reporting: { readonly input?: number; readonly output?: number; readonly cost?: number } = {}): FakeResponse {
  return {
    stdout: {
      subtype: 'success',
      is_error: false,
      result,
      ...(reporting.input === undefined && reporting.output === undefined ? {} : { usage: { input_tokens: reporting.input ?? 0, output_tokens: reporting.output ?? 0 } }),
      ...(reporting.cost === undefined ? {} : { total_cost_usd: reporting.cost }),
    },
  };
}

const failedReply: FakeResponse = { stdout: { subtype: 'error_during_execution', is_error: true, result: 'the fake provider failed' }, exitCode: 1 };

async function withEnvironment<T>(values: Readonly<Record<string, string | undefined>>, operation: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await operation();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * FIX-EVAL-BUNDLES, FIX-FAKE-CLAUDE and FIX-STORE-READER: request bundles in a temporary request directory selected
 * through LLM_CONFIG and a temporary HOME, the fake claude CLI with one reply per invocation (the last repeats), and
 * a temporary run store root. The previous environment is restored and the directory removed, also when the test fails.
 */
async function withEvaluation<T>(bundles: Readonly<Record<string, Bundle>>, responses: readonly FakeResponse[], operation: (fixture: Fixture) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-evaluation-sets-'));
  try {
    const requests = join(root, 'requests');
    for (const [name, bundle] of Object.entries(bundles)) {
      const directory = join(requests, name);
      await mkdir(directory, { recursive: true });
      for (const [suffix, content] of Object.entries(bundle.files)) {
        await writeFile(join(directory, `${name}.${suffix}`), typeof content === 'string' ? content : JSON.stringify(content));
      }
      if (bundle.cases !== undefined) {
        await mkdir(join(directory, `${name}.eval`), { recursive: true });
        for (const [id, content] of Object.entries(bundle.cases)) {
          await writeFile(join(directory, `${name}.eval`, `${id}.json`), typeof content === 'string' ? content : JSON.stringify(content));
        }
      }
    }
    await writeFile(join(root, 'config.json'), JSON.stringify({ requestsDirectory: requests }));
    const responsesPath = join(root, 'responses.json');
    const log = join(root, 'invocations.jsonl');
    await writeFile(responsesPath, JSON.stringify(responses));
    const runs = join(root, 'runs');
    const fixture: Fixture = {
      root,
      requests,
      runs,
      store: RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: runs }),
      async invocations() {
        try {
          return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { stdin: string }).stdin);
        } catch {
          return [];
        }
      },
    };
    return await withEnvironment({
      HOME: root,
      LLM_CONFIG: root,
      LLM_CLAUDE_EXECUTABLE: FAKE,
      FAKE_CLAUDE_RESPONSES: responsesPath,
      FAKE_CLAUDE_LOG: log,
      LLM_RUN_STORE: 'jsonl',
      LLM_RUN_STORE_ROOT: runs,
      LLM_CHAT_SESSION_ROOT: join(root, 'chats'),
      LLM_CHAT_ID: undefined,
    }, () => operation(fixture));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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

async function records(store: RunStore): Promise<RunRecord[]> {
  const found: RunRecord[] = [];
  for await (const entry of store.iterate()) {
    assert.ok('record' in entry, 'every line of the store is a valid run record');
    found.push(entry.record);
  }
  return found;
}

async function signals(store: RunStore, runId: string): Promise<readonly Signal[]> {
  return store.readSignals!(runId);
}

/** Every file below `root` with its bytes, so that "unchanged" means byte for byte. */
async function snapshot(root: string, relative = ''): Promise<Map<string, string | null>> {
  const found = new Map<string, string | null>();
  const entries = await readdir(join(root, relative), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(relative, entry.name);
    if (entry.isDirectory()) {
      found.set(path, null);
      for (const [child, content] of await snapshot(root, path)) found.set(child, content);
    } else {
      found.set(path, (await readFile(join(root, path))).toString('base64'));
    }
  }
  return found;
}

/** FIX-SCHEMAS: a schema file of the worktree compiled with Ajv 2020 and ajv-formats, as the repository's own validators are. */
async function compiledSchema(relativePath: string): Promise<{ readonly schema: Record<string, any>; readonly validate: ValidateFunction }> {
  const schema = JSON.parse(await readFile(join(repositoryRoot, relativePath), 'utf8')) as Record<string, any>;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return { schema, validate: ajv.compile(schema) };
}

const evalCase = (parameters: object, grader: object): object => ({ schema: EVAL_CASE_ID, parameters, grader });

const PARAMETERS_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: ['topic'],
  properties: { topic: { type: 'string' } },
};

/** The `report` bundle: variants `base` (the default) and `alt` with its own prompt, and the cases `a` (grade 1 for `{"ok":true}`) and `b` (grade 0). */
const REPORT: Bundle = {
  files: {
    'prompt.md': 'BASE report on $${topic}$$.',
    'parameters.schema.json': PARAMETERS_SCHEMA,
    'alt.prompt.md': 'ALT report on $${topic}$$.',
    'variants.json': { schema: VARIANTS_ID, default: 'base', variants: { base: {}, alt: { promptFile: 'report.alt.prompt.md' } } },
  },
  cases: {
    a: evalCase({ topic: 'topic-a' }, { type: 'equals', expected: { ok: true } }),
    b: evalCase({ topic: 'topic-b' }, { type: 'equals', expected: { ok: false } }),
  },
};

/** A bundle without a variants file: one prompt with a parameter. */
const PLAIN_FILES = { 'prompt.md': 'Report on $${topic}$$.', 'parameters.schema.json': PARAMETERS_SCHEMA };

const OK = reply('{"ok":true}');
const SEED = ['req', 'report', '--parameters', '{"topic":"seed"}'] as const;

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}

function cells(line: string): string[] {
  return line.trim().split(/\s+/u);
}

// ---------------------------------------------------------------------------------------------
// eval-case/v1
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0040-10000000_TC-EVAL-CASE-SCHEMA
test('WI-0040-10000000_TC-EVAL-CASE-SCHEMA eval-case/v1 accepts its examples and the fixture cases and rejects its negative examples', async () => {
  const { schema, validate } = await compiledSchema('schemas/eval-case/v1/eval-case.schema.json');
  assert.equal(schema.$id, EVAL_CASE_ID);

  const examples = schema.examples as Array<{ grader: { type: string } }>;
  assert.deepEqual([...new Set(examples.map((example) => example.grader.type))].sort(), ['equals', 'schema', 'subset']);
  for (const example of examples) assert.equal(validate(example), true, JSON.stringify(validate.errors));

  const negatives = schema['x-negativeExamples'] as Array<Record<string, any>>;
  for (const negative of negatives) assert.equal(validate(negative), false, JSON.stringify(negative));
  assert.ok(negatives.some((negative) => !('grader' in negative)), 'a case without grader');
  assert.ok(negatives.some((negative) => negative.grader?.type === 'contains'), 'a grader of an unknown type');
  assert.ok(negatives.some((negative) => 'label' in negative), 'a case with a member the schema does not define');
  assert.ok(negatives.some((negative) => Array.isArray(negative.parameters)), 'parameters that is not an object');
  assert.ok(negatives.some((negative) => negative.grader?.type === 'schema' && !('schema' in negative.grader)), 'a schema grader without schema');

  // The valid fixture cases validate; closed members and the type-specific member are enforced.
  for (const fixture of [...Object.values(REPORT.cases!), evalCase({}, { type: 'equals', expected: null }), evalCase({ topic: 'x' }, { type: 'subset', expected: [1] })]) {
    assert.equal(validate(fixture), true, JSON.stringify(validate.errors));
  }
  assert.equal(validate(evalCase({}, { type: 'equals' })), false, 'equals without expected');
  assert.equal(validate(evalCase({}, { type: 'subset' })), false, 'subset without expected');
  assert.equal(validate(evalCase({}, { expected: 1 })), false, 'a grader without type');
  assert.equal(validate(evalCase({}, { type: 'schema', schema: 'string' })), false, 'a schema grader whose schema is not an object');
  assert.equal(validate(evalCase({}, { type: 'equals', expected: 1, extra: true })), false, 'a grader with an undefined member');
});

// ---------------------------------------------------------------------------------------------
// graders
// ---------------------------------------------------------------------------------------------

const SATISFIED = { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } };

/** The cases of TC-GRADERS in case-ID order, each with the content the fake returns and the grade it must get. */
const GRADED: ReadonlyArray<readonly [string, object, string, 0 | 1]> = [
  ['c01', { type: 'equals', expected: { a: 1, b: [1, 2], c: { d: 'x', e: null } } }, '{"c":{"e":null,"d":"x"},"b":[1,2],"a":1}', 1],
  ['c02', { type: 'subset', expected: { a: 1, n: { x: 1 } } }, '{"a":1,"extra":true,"n":{"x":1,"y":2}}', 1],
  ['c03', { type: 'schema', schema: SATISFIED }, '{"n":3}', 1],
  ['c04', { type: 'equals', expected: { a: 1 } }, '{"a":1,"b":2}', 0],
  ['c05', { type: 'equals', expected: { l: [1, 2, 3] } }, '{"l":[3,2,1]}', 0],
  ['c06', { type: 'subset', expected: { a: 1, b: 2 } }, '{"a":1}', 0],
  ['c07', { type: 'subset', expected: { n: { x: 1 } } }, '{"n":{"x":2}}', 0],
  ['c08', { type: 'schema', schema: SATISFIED }, '{"n":"3"}', 0],
  ['c09', { type: 'equals', expected: 'x' }, 'not json at all', 0],
  ['c10', { type: 'subset', expected: { a: 1 } }, 'plain text', 0],
  ['c11', { type: 'schema', schema: SATISFIED }, '{"n":', 0],
];

// SDLC-TEST-CASE: WI-0040-10000000_TC-GRADERS
test('WI-0040-10000000_TC-GRADERS equals, subset and schema grade the returned content, and content that is not JSON fails every grader', async () => {
  const bundle: Bundle = {
    files: PLAIN_FILES,
    cases: Object.fromEntries(GRADED.map(([id, grader]) => [id, evalCase({ topic: id }, grader)])),
  };
  await withEvaluation({ graded: bundle }, GRADED.map(([, , content]) => reply(content)), async ({ store, invocations }) => {
    const ran = await run(['eval', 'graded']);
    assert.equal(ran.exitCode, 0, ran.stderr);
    assert.equal((await invocations()).length, GRADED.length);

    const evaluated = (await records(store)).filter((record) => record.evaluationId !== undefined);
    assert.equal(evaluated.length, GRADED.length);
    for (const [index, record] of evaluated.entries()) {
      const [id, , , grade] = GRADED[index]!;
      const passes = (await signals(store, record.runId)).filter((signal) => signal.metric === 'eval.pass');
      assert.equal(passes.length, 1, id);
      assert.equal(passes[0]!.value, grade, `case ${id}`);
      assert.equal(passes[0]!.source, 'deterministic');
    }
  });

  // Content that is null fails every grader, and the rules the table above does not reach.
  for (const grader of [{ type: 'equals', expected: null }, { type: 'subset', expected: null }, { type: 'schema', schema: {} }] as const) {
    assert.equal(gradeContent(grader, null), 0, `${grader.type} with null content`);
  }
  assert.equal(gradeContent({ type: 'equals', expected: null }, 'null'), 1);
  assert.equal(gradeContent({ type: 'subset', expected: [1, 2] }, '[1,2]'), 1, 'a subset of a non-object is an equality');
  assert.equal(gradeContent({ type: 'subset', expected: [1, 2] }, '[1,2,3]'), 0);
  assert.equal(gradeContent({ type: 'subset', expected: { a: 1 } }, '[1]'), 0, 'an object expected needs an object output');
  assert.equal(gradeContent({ type: 'equals', expected: { a: 1 } }, '{"a":"1"}'), 0, 'strings and numbers differ');
});

// ---------------------------------------------------------------------------------------------
// llm eval
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0040-10000000_TC-RUNS-AND-SIGNALS
test('WI-0040-10000000_TC-RUNS-AND-SIGNALS llm eval runs each chosen case against each chosen variant in order, as recorded runs that share one evaluation ID, each with one eval.pass signal', async () => {
  const runRecordSchemas = {
    v1: await compiledSchema('schemas/run-record/v1/run-record.schema.json'),
    v2: await compiledSchema('schemas/run-record/v2/run-record.schema.json'),
  };
  const signalSchema = await compiledSchema('schemas/signal/v1/signal.schema.json');
  await withEvaluation({ report: REPORT }, [OK], async ({ store, invocations }) => {
    const seeded = await run([...SEED]);
    assert.equal(seeded.exitCode, 0, seeded.stderr);
    const [seedRecord] = await records(store);
    assert.equal(seedRecord!.evaluationId, undefined, 'a request run is not part of an evaluation');

    const both = await run(['eval', 'report', '--variant', 'alt', '--variant', 'base']);
    assert.equal(both.exitCode, 0, both.stderr);
    const afterBoth = await records(store);
    assert.equal(afterBoth.length, 5);
    const first = afterBoth.slice(1);
    const prompts = (await invocations()).slice(1);
    assert.equal(prompts.length, 4);
    const expectedPairs = [['alt', 'topic-a'], ['alt', 'topic-b'], ['base', 'topic-a'], ['base', 'topic-b']] as const;
    for (const [index, [variant, topic]] of expectedPairs.entries()) {
      assert.ok(prompts[index]!.includes(`${variant.toUpperCase()} report on ${topic}.`), `invocation ${index} is (${variant}, ${topic})`);
      const record = first[index]!;
      assert.equal(record.requestName, 'report');
      assert.equal(record.variant?.name, variant);
      // A record is validated against the run-record version its own schema names: a run against a named variant is v2.
      const recordSchema = runRecordSchemas[runRecordVersion(record) as keyof typeof runRecordSchemas];
      assert.equal(recordSchema.validate(record), true, JSON.stringify(recordSchema.validate.errors));
      const passes = (await signals(store, record.runId)).filter((signal) => signal.metric === 'eval.pass');
      assert.equal(passes.length, 1);
      assert.equal(signalSchema.validate(passes[0]), true, JSON.stringify(signalSchema.validate.errors));
      assert.equal(passes[0]!.source, 'deterministic');
      assert.equal(passes[0]!.value, topic === 'topic-a' ? 1 : 0, 'the grade of its own case run');
    }
    const firstId = first[0]!.evaluationId;
    assert.equal(typeof firstId, 'string');
    assert.ok(first.every((record) => record.evaluationId === firstId), 'the four share one evaluation ID');
    assert.notEqual(firstId, seedRecord!.evaluationId);
    // The signals llm records beside every run stay.
    assert.ok((await signals(store, first[0]!.runId)).some((signal) => signal.metric === 'llm.parameters_valid'));

    const byDefault = await run(['eval', 'report']);
    assert.equal(byDefault.exitCode, 0, byDefault.stderr);
    const defaultRecords = (await records(store)).slice(5);
    assert.deepEqual(defaultRecords.map((record) => record.variant?.name), ['base', 'base']);
    assert.equal((await invocations()).length, 7);

    const onlyB = await run(['eval', 'report', '--case', 'b']);
    assert.equal(onlyB.exitCode, 0, onlyB.stderr);
    const bRecords = (await records(store)).slice(7);
    assert.equal(bRecords.length, 1);
    const allPrompts = await invocations();
    assert.equal(allPrompts.length, 8);
    assert.ok(allPrompts[7]!.includes('BASE report on topic-b.'));
    assert.equal(bRecords[0]!.variant?.name, 'base');

    const ids = [firstId, defaultRecords[0]!.evaluationId, bRecords[0]!.evaluationId];
    assert.equal(new Set(ids).size, 3, 'one new evaluation ID for every invocation');
    assert.equal(defaultRecords[1]!.evaluationId, ids[1]);
    assert.ok(ids.every((id) => id !== undefined && id.length > 0));
    // Each table names the evaluation ID of its own records.
    assert.ok(both.stdout.startsWith(`evaluation ${firstId}\n`));
  });
});

// SDLC-TEST-CASE: WI-0040-10000000_TC-DEFAULT-VARIANT-SPLIT
test('WI-0040-10000000_TC-DEFAULT-VARIANT-SPLIT llm eval without --variant runs the variants file default even when the policy is a split that never selects it', async () => {
  const SPLIT_REPORT: Bundle = {
    ...REPORT,
    files: {
      ...REPORT.files,
      'variants.json': {
        schema: 'https://schemas.handschuh.dev/llm/request-variants/v2',
        default: 'base',
        policy: { type: 'split', weights: { alt: 100, base: 0 } },
        variants: { base: {}, alt: { promptFile: 'report.alt.prompt.md' } },
      },
    },
  };
  await withEvaluation({ report: SPLIT_REPORT }, [OK], async ({ store, invocations }) => {
    const byDefault = await run(['eval', 'report']);
    assert.equal(byDefault.exitCode, 0, byDefault.stderr);
    const prompts = await invocations();
    assert.equal(prompts.length, 2);
    assert.ok(prompts.every((prompt) => prompt.includes('BASE report on ')), 'the default variant, not the one the split draws');
    const defaultRows = lines(byDefault.stdout).slice(2).map(cells);
    assert.deepEqual(defaultRows.map((row) => row[0]), ['base']);
    assert.deepEqual((await records(store)).map((record) => record.variant?.name), ['base', 'base']);

    const explicit = await run(['eval', 'report', '--variant', 'alt']);
    assert.equal(explicit.exitCode, 0, explicit.stderr);
    const all = await invocations();
    assert.equal(all.length, 4);
    assert.ok(all.slice(2).every((prompt) => prompt.includes('ALT report on ')));
    assert.deepEqual(lines(explicit.stdout).slice(2).map(cells).map((row) => row[0]), ['alt']);
  });
});

// SDLC-TEST-CASE: WI-0040-10000000_TC-TABLE-AND-FAILED-RUN
test('WI-0040-10000000_TC-TABLE-AND-FAILED-RUN the per-variant table reports cases, passed, rate, tokens, cost and latency, and a failed case run counts as not passed without stopping the evaluation', async () => {
  const responses = [
    reply('{"ok":true}', { input: 100, output: 20, cost: 0.25 }),
    reply('{"ok":true}', { input: 100, output: 20, cost: 0.5 }),
    reply('{"ok":true}', { input: 10, output: 5 }),
    failedReply,
  ];
  await withEvaluation({ report: REPORT }, responses, async ({ store, invocations }) => {
    const ran = await run(['eval', 'report', '--variant', 'alt', '--variant', 'base']);
    assert.equal(ran.exitCode, 0, ran.stderr);
    assert.equal(ran.stderr, '');
    assert.equal((await invocations()).length, 4, 'the failed run does not stop the evaluation');

    const stored = await records(store);
    assert.equal(stored.length, 4);
    const evaluationId = stored[0]!.evaluationId!;
    assert.ok(stored.every((record) => record.evaluationId === evaluationId), 'the failed run record carries the evaluation ID too');
    const [altA, altB, baseA, baseB] = stored as [RunRecord, RunRecord, RunRecord, RunRecord];
    assert.notEqual(baseB.status, 'success');
    assert.equal(baseB.variant?.name, 'base');

    assert.equal(ran.stdout.split('\n').length, 5, 'exactly four lines, each ending in a newline');
    const output = lines(ran.stdout);
    assert.equal(output.length, 4);
    assert.equal(output[0], `evaluation ${evaluationId}`);
    assert.deepEqual(cells(output[1]!), ['variant', 'cases', 'passed', 'rate', 'tokens', 'cost', 'latency_ms']);
    assert.deepEqual(cells(output[2]!), ['alt', '2', '1', '0.50', '240', '0.75', String(Math.round((altA.durationMs + altB.durationMs) / 2))]);
    assert.deepEqual(cells(output[3]!), ['base', '2', '1', '0.50', '15', 'unknown', String(Math.round(baseA.durationMs))]);

    for (const record of [altA, altB, baseA]) {
      assert.equal((await signals(store, record.runId)).filter((signal) => signal.metric === 'eval.pass').length, 1);
    }
    assert.equal((await signals(store, baseB.runId)).filter((signal) => signal.metric === 'eval.pass').length, 0, 'the failed run gets no eval.pass signal');
  });
});

// SDLC-TEST-CASE: WI-0040-10000000_TC-HARNESS-AND-USAGE-ERRORS
test('WI-0040-10000000_TC-HARNESS-AND-USAGE-ERRORS harness errors exit 1 with a configuration_error before any run, a store that cannot be written exits 1, and usage errors exit 2', async () => {
  const bundles: Record<string, Bundle> = {
    report: REPORT,
    nocases: { files: PLAIN_FILES },
    emptyeval: { files: PLAIN_FILES, cases: {} },
    notjson: { files: PLAIN_FILES, cases: { good: evalCase({ topic: 'x' }, { type: 'equals', expected: 1 }), broken: '{not json' } },
    undefinedmember: { files: PLAIN_FILES, cases: { odd: { ...evalCase({ topic: 'x' }, { type: 'equals', expected: 1 }), label: 'undefined' } } },
    badschema: { files: PLAIN_FILES, cases: { schema: evalCase({ topic: 'x' }, { type: 'schema', schema: { type: 12 } }) } },
  };
  await withEvaluation(bundles, [OK], async ({ root, runs, invocations }) => {
    const seeded = await run([...SEED]);
    assert.equal(seeded.exitCode, 0, seeded.stderr);
    const before = await snapshot(runs);
    assert.ok(before.size > 0);
    const calls = (await invocations()).length;

    const harness: ReadonlyArray<readonly [readonly string[], RegExp | undefined]> = [
      [['eval', 'no-such-request'], undefined],
      [['eval', 'nocases'], undefined],
      [['eval', 'emptyeval'], undefined],
      [['eval', 'notjson'], /broken\.json/u],
      [['eval', 'undefinedmember'], /odd\.json/u],
      [['eval', 'badschema'], /schema\.json/u],
      [['eval', 'report', '--case', 'missing'], /missing/u],
      [['eval', 'report', '--case', 'a', '--case', 'missing'], /missing/u],
      [['eval', 'report', '--variant', 'missing'], /missing/u],
      [['eval', 'report', '--variant', 'alt', '--variant', 'missing'], /missing/u],
      [['eval', 'nocases', '--variant', 'base'], undefined],
    ];
    for (const [args, message] of harness) {
      const ran = await run(args);
      assert.equal(ran.exitCode, 1, args.join(' '));
      assert.equal(ran.stdout, '', args.join(' '));
      const error = JSON.parse(ran.stderr) as { status: string; errors: Array<{ code: string; phase: string; message: string }> };
      assert.equal(error.status, 'configuration_error', args.join(' '));
      assert.equal(error.errors.length, 1);
      if (message !== undefined) assert.match(error.errors[0]!.message, message, args.join(' '));
      assert.equal((await invocations()).length, calls, `${args.join(' ')} invokes nothing`);
      assert.deepEqual(await snapshot(runs), before, `${args.join(' ')} writes nothing`);
    }

    // A store root that cannot be written is a harness error without a table.
    const unwritable = join(root, 'not-a-directory');
    await writeFile(unwritable, 'a regular file');
    await withEnvironment({ LLM_RUN_STORE_ROOT: unwritable }, async () => {
      const ran = await run(['eval', 'report']);
      assert.equal(ran.exitCode, 1);
      assert.equal(ran.stdout, '');
      const error = JSON.parse(ran.stderr) as { status: string; errors: unknown[] };
      assert.equal(error.status, 'configuration_error');
      assert.equal(error.errors.length, 1);
    });

    // Usage errors run nothing.
    const usage: ReadonlyArray<readonly string[]> = [
      ['eval'],
      ['eval', 'report', '--variant'],
      ['eval', 'report', '--case'],
      ['eval', 'report', '--variant', '--case', 'a'],
      ['eval', 'report', '--unknown'],
      ['eval', 'report', '--tag', 'k=v'],
      ['eval', 'report', 'other'],
    ];
    const callsBefore = (await invocations()).length;
    for (const args of usage) {
      const ran = await run(args);
      assert.equal(ran.exitCode, 2, args.join(' '));
      assert.equal(ran.stdout, '', args.join(' '));
      assert.equal((JSON.parse(ran.stderr) as { status: string }).status, 'input_invalid');
    }
    assert.equal((await invocations()).length, callsBefore, 'usage errors invoke nothing');
    assert.deepEqual(await snapshot(runs), before, 'usage errors write nothing');
    // `eval` always selects the command: it is never a bare-prompt continuation.
    assert.match((await run(['eval'])).stderr, /llm eval <request>/u);
  });
});

// ---------------------------------------------------------------------------------------------
// documentation and unchanged behavior
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0040-10000000_TC-DOCUMENTATION
test('WI-0040-10000000_TC-DOCUMENTATION README.md, SKILL.md and llm --help describe evaluation sets', async () => {
  const required = ['.eval/', 'schemas/eval-case/v1/eval-case.schema.json', 'equals', 'subset', EVAL_USAGE, 'evaluationId', 'eval.pass', 'deterministic', 'latency_ms', 'harness error'];
  for (const file of ['README.md', 'SKILL.md']) {
    const text = await readFile(join(repositoryRoot, file), 'utf8');
    for (const part of required) assert.ok(text.includes(part), `${file} contains ${part}`);
  }
  const help = await run(['--help']);
  assert.equal(help.exitCode, 0);
  assert.ok(help.stdout.includes(EVAL_USAGE), 'llm --help prints the llm eval usage line');
});

// SDLC-TEST-CASE: WI-0040-10000000_TC-BUNDLE-UNCHANGED
test('WI-0040-10000000_TC-BUNDLE-UNCHANGED a bundle with an .eval directory lists, dry-runs and completes as without it', async () => {
  const withCases: Bundle = { files: { 'prompt.md': 'Say hello.' }, cases: { good: evalCase({}, { type: 'equals', expected: 'x' }), broken: '{not json' } };
  const withoutCases: Bundle = { files: withCases.files };
  const observed: Captured[][] = [];
  for (const bundle of [withCases, withoutCases]) {
    await withEvaluation({ plain: bundle }, [reply('hello')], async ({ invocations }) => {
      const listing = await run(['req', '-h']);
      const dry = await run(['req', 'plain', '--dry-run']);
      const completed = await run(['req', 'plain']);
      assert.equal(listing.exitCode, 0, listing.stderr);
      assert.ok(listing.stdout.includes('plain'), 'llm req -h lists the request');
      assert.equal(dry.exitCode, 0, dry.stderr);
      assert.equal(completed.exitCode, 0, completed.stderr);
      assert.equal((await invocations()).length, 1, 'llm req plain invokes the fake claude CLI once');
      observed.push([listing, dry, completed]);
    });
  }
  assert.equal(observed[0]![1]!.stdout, observed[1]![1]!.stdout, 'the dry-run documents are identical');
  assert.equal(observed[0]![2]!.stdout, observed[1]![2]!.stdout);
});
