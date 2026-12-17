import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { RunStoreFactory, type RunStore } from '../src/run-store.js';
import type { RunRecord } from '../src/run-record.js';
import type { Signal } from '../src/signal.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = resolve(repositoryRoot, 'tests/fixtures/fake-claude.mjs');
const EVAL_CASE_V1_ID = 'https://schemas.handschuh.dev/llm/eval-case/v1';
const EVAL_CASE_V2_ID = 'https://schemas.handschuh.dev/llm/eval-case/v2';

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
  /** The files `<name>.eval/<case-id>.json`. */
  readonly cases?: Readonly<Record<string, string | object>>;
}

/** The two configured request directories: the evaluated requests live in `primary`, the evaluators in `secondary`. */
interface Directories {
  readonly primary: Readonly<Record<string, Bundle>>;
  readonly secondary: Readonly<Record<string, Bundle>>;
}

interface Fixture {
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
  return { stdout: { subtype: 'success', is_error: false, result, ...reportingFields(reporting) } };
}

/** The reply of a request with an output schema: the structured output the evaluator returns. */
function structured(output: unknown, reporting: { readonly input?: number; readonly output?: number; readonly cost?: number } = {}): FakeResponse {
  return { stdout: { subtype: 'success', is_error: false, structured_output: output, ...reportingFields(reporting) } };
}

function reportingFields(reporting: { readonly input?: number; readonly output?: number; readonly cost?: number }): object {
  return {
    ...(reporting.input === undefined && reporting.output === undefined ? {} : { usage: { input_tokens: reporting.input ?? 0, output_tokens: reporting.output ?? 0 } }),
    ...(reporting.cost === undefined ? {} : { total_cost_usd: reporting.cost }),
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

async function writeBundles(directory: string, bundles: Readonly<Record<string, Bundle>>): Promise<void> {
  await mkdir(directory, { recursive: true });
  for (const [name, bundle] of Object.entries(bundles)) {
    const bundleDirectory = join(directory, name);
    await mkdir(bundleDirectory, { recursive: true });
    for (const [suffix, content] of Object.entries(bundle.files)) {
      await writeFile(join(bundleDirectory, `${name}.${suffix}`), typeof content === 'string' ? content : JSON.stringify(content));
    }
    if (bundle.cases !== undefined) {
      await mkdir(join(bundleDirectory, `${name}.eval`), { recursive: true });
      for (const [id, content] of Object.entries(bundle.cases)) {
        await writeFile(join(bundleDirectory, `${name}.eval`, `${id}.json`), typeof content === 'string' ? content : JSON.stringify(content));
      }
    }
  }
}

/**
 * FIX-EVALUATOR-BUNDLES, FIX-FAKE-CLAUDE and FIX-STORE-READER: request bundles in two temporary request directories selected
 * through LLM_CONFIG (`requestDirectories`) and a temporary HOME, the fake claude CLI with one reply per invocation (the last
 * repeats), and a temporary run store root. The previous environment is restored and the directory removed, also when the test fails.
 */
async function withEvaluators<T>(directories: Directories, responses: readonly FakeResponse[], operation: (fixture: Fixture) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-evaluator-requests-'));
  try {
    const primary = join(root, 'requests-primary');
    const secondary = join(root, 'requests-secondary');
    await writeBundles(primary, directories.primary);
    await writeBundles(secondary, directories.secondary);
    await writeFile(join(root, 'config.json'), JSON.stringify({ requestDirectories: [primary, secondary] }));
    const responsesPath = join(root, 'responses.json');
    const log = join(root, 'invocations.jsonl');
    await writeFile(responsesPath, JSON.stringify(responses));
    const runs = join(root, 'runs');
    const fixture: Fixture = {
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

function lines(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}

function cells(line: string): string[] {
  return line.trim().split(/\s+/u);
}

const v1Case = (parameters: object, grader: object): object => ({ schema: EVAL_CASE_V1_ID, parameters, grader });
const v2Case = (parameters: object, grader: object): object => ({ schema: EVAL_CASE_V2_ID, parameters, grader });

const PARAMETERS_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: ['topic'],
  properties: { topic: { type: 'string' } },
};

const JUDGE_PARAMETERS_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  additionalProperties: false,
  required: ['subject', 'answer'],
  properties: { subject: { type: 'string' }, answer: { type: 'string' } },
};

const SCORE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  required: ['score'],
  properties: { score: { type: 'number' }, rationale: { type: 'string' } },
};

/** The evaluator `judge`: a prompt over `subject` and `answer`, and an output schema with a required numeric score and a string rationale. */
const JUDGE: Bundle = {
  files: {
    'prompt.md': 'JUDGE the answer to $${subject}$$: $${answer}$$',
    'parameters.schema.json': JUDGE_PARAMETERS_SCHEMA,
    'outputSchema.json': SCORE_SCHEMA,
  },
};

/** The mapping of the evaluator grader: `subject` from the case's `topic`, `answer` from the output. */
const JUDGE_GRADER = {
  type: 'evaluator',
  request: 'judge',
  parameters: { subject: { from: 'case', parameter: 'topic' }, answer: { from: 'output' } },
};

const REPORT_FILES = { 'prompt.md': 'Report on $${topic}$$.', 'parameters.schema.json': PARAMETERS_SCHEMA };

// ---------------------------------------------------------------------------------------------
// eval-case/v2
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0041-10000000_TC-EVAL-CASE-V2-SCHEMA
test('WI-0041-10000000_TC-EVAL-CASE-V2-SCHEMA eval-case/v2 accepts its examples, the evaluator grader among them, and rejects its negative examples', async () => {
  const { schema, validate } = await compiledSchema('schemas/eval-case/v2/eval-case.schema.json');
  assert.equal(schema.$id, EVAL_CASE_V2_ID);

  const examples = schema.examples as Array<{ grader: { type: string; parameters?: Record<string, { from: string }> } }>;
  assert.deepEqual([...new Set(examples.map((example) => example.grader.type))].sort(), ['equals', 'evaluator', 'schema', 'subset']);
  for (const example of examples) assert.equal(validate(example), true, JSON.stringify(validate.errors));
  assert.ok(examples.some((example) => {
    const from = Object.values(example.grader.parameters ?? {}).map((value) => value.from);
    return example.grader.type === 'evaluator' && from.includes('case') && from.includes('output');
  }), 'an evaluator grader that maps one parameter from the case and one from the output');

  const negatives = schema['x-negativeExamples'] as Array<Record<string, any>>;
  for (const negative of negatives) assert.equal(validate(negative), false, JSON.stringify(negative));
  const evaluators = negatives.filter((negative) => negative.grader?.type === 'evaluator');
  assert.ok(evaluators.some((negative) => !('request' in negative.grader)), 'an evaluator grader without request');
  assert.ok(evaluators.some((negative) => !('parameters' in negative.grader)), 'an evaluator grader without parameters');
  assert.ok(evaluators.some((negative) => Object.values<any>(negative.grader.parameters ?? {}).some((value) => value.from !== 'case' && value.from !== 'output')), 'a mapping value whose from is neither case nor output');
  assert.ok(evaluators.some((negative) => Object.values<any>(negative.grader.parameters ?? {}).some((value) => value.from === 'case' && !('parameter' in value))), 'a case mapping value without parameter');
  assert.ok(evaluators.some((negative) => Object.keys(negative.grader).some((name) => !['type', 'request', 'parameters'].includes(name))), 'an evaluator grader with an undefined member');
  assert.ok(negatives.some((negative) => negative.schema === EVAL_CASE_V1_ID), 'a case whose schema is the eval-case/v1 identifier');

  // The grader kinds of eval-case/v1 keep their rules, and the mapping and the grader stay closed.
  assert.equal(validate(v2Case({}, { type: 'equals', expected: null })), true);
  assert.equal(validate(v2Case({}, { type: 'subset', expected: [1] })), true);
  assert.equal(validate(v2Case({}, { type: 'schema', schema: { type: 'string' } })), true);
  assert.equal(validate(v2Case({}, { type: 'equals' })), false, 'equals without expected');
  assert.equal(validate(v2Case({}, { type: 'schema', schema: 'string' })), false, 'a schema grader whose schema is not an object');
  assert.equal(validate(v2Case({}, { type: 'equals', expected: 1, extra: true })), false, 'a deterministic grader with an undefined member');
  assert.equal(validate(v2Case({}, { type: 'evaluator', request: 'judge', parameters: {} })), true, 'an evaluator without parameters to map');
  assert.equal(validate(v2Case({}, { type: 'evaluator', request: 'judge', parameters: { a: { from: 'output', parameter: 'x' } } })), false, 'an output mapping value with an undefined member');
  assert.equal(validate(v2Case({}, { type: 'evaluator', request: 'judge', parameters: { a: { from: 'case', parameter: '' } } })), false, 'a case mapping value with an empty parameter');
  assert.equal(validate(v2Case([], JUDGE_GRADER)), false, 'parameters that is not an object');
});

// ---------------------------------------------------------------------------------------------
// the evaluator run and its score
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0041-10000000_TC-EVALUATOR-RUN-AND-SCORE
test('WI-0041-10000000_TC-EVALUATOR-RUN-AND-SCORE an evaluator-graded case run is followed by one recorded evaluator run with parentRunId, whose score becomes the eval.score signal of the evaluated run', async () => {
  const report: Bundle = {
    files: REPORT_FILES,
    cases: {
      a: v2Case({ topic: 'topic-a' }, JUDGE_GRADER),
      b: v1Case({ topic: 'topic-b' }, { type: 'equals', expected: { ok: true } }),
    },
  };
  const responses = [
    reply('The answer for topic-a.', { input: 10, output: 5, cost: 0.25 }),
    structured({ score: 0.75, rationale: 'a long explanation that is never stored' }, { input: 1000, output: 500, cost: 9 }),
    reply('{"ok":true}', { input: 20, output: 10, cost: 0.5 }),
  ];
  await withEvaluators({ primary: { report }, secondary: { judge: JUDGE } }, responses, async ({ store, invocations }) => {
    const ran = await run(['eval', 'report']);
    assert.equal(ran.exitCode, 0, ran.stderr);

    const prompts = await invocations();
    assert.equal(prompts.length, 3, 'case a, the judge, case b');
    assert.ok(prompts[0]!.includes('Report on topic-a.'));
    assert.ok(prompts[1]!.includes('JUDGE the answer to topic-a: The answer for topic-a.'), 'the judge prompt holds the mapped case value and the returned content');
    assert.ok(prompts[2]!.includes('Report on topic-b.'));

    const stored = await records(store);
    assert.equal(stored.length, 3);
    const [caseA, judge, caseB] = stored as [RunRecord, RunRecord, RunRecord];
    assert.equal(caseA.requestName, 'report');
    assert.equal(caseB.requestName, 'report');
    assert.equal(typeof caseA.evaluationId, 'string');
    assert.equal(caseB.evaluationId, caseA.evaluationId);
    assert.equal(judge.requestName, 'judge');
    assert.equal(judge.parentRunId, caseA.runId);
    assert.equal(judge.evaluationId, undefined, 'the judge record is no part of the evaluation');
    assert.equal(caseA.parentRunId, undefined);
    assert.equal(caseB.parentRunId, undefined);

    const scoreOfA = (await signals(store, caseA.runId)).filter((signal) => signal.metric === 'eval.score');
    assert.equal(scoreOfA.length, 1);
    assert.equal(scoreOfA[0]!.value, 0.75);
    assert.equal(scoreOfA[0]!.source, 'evaluator');
    assert.equal(scoreOfA[0]!.sourceId, judge.runId);
    assert.equal(scoreOfA[0]!.note, undefined, 'the rationale is not stored');
    assert.equal((await signals(store, caseA.runId)).filter((signal) => signal.metric === 'eval.pass').length, 0, 'an evaluator-graded case has no eval.pass signal');
    const passOfB = (await signals(store, caseB.runId)).filter((signal) => signal.metric === 'eval.pass');
    assert.equal(passOfB.length, 1);
    assert.equal(passOfB[0]!.value, 1);
    assert.ok((await signals(store, judge.runId)).every((signal) => signal.metric !== 'eval.score' && signal.metric !== 'eval.pass'));
    assert.equal(JSON.stringify(await signals(store, caseA.runId)).includes('long explanation'), false, 'no signal holds the rationale');

    const output = lines(ran.stdout);
    assert.equal(output.length, 3);
    assert.deepEqual(cells(output[1]!), ['variant', 'cases', 'passed', 'rate', 'tokens', 'cost', 'latency_ms']);
    const row = cells(output[2]!);
    assert.deepEqual(row.slice(0, 6), ['default', '2', '1', '0.50', '45', '0.75'], 'the tokens and the cost of the two case runs, without the judge');
  });
});

// SDLC-TEST-CASE: WI-0041-10000000_TC-EVALUATOR-NO-SCORE
test('WI-0041-10000000_TC-EVALUATOR-NO-SCORE an evaluator that returns no numeric score or fails records no eval.score and does not stop the evaluation, and a failed case run gets no evaluator run', async () => {
  const cases = Object.fromEntries(['c1', 'c2', 'c3', 'c4'].map((id) => [id, v2Case({ topic: id }, JUDGE_GRADER)]));
  const responses = [
    reply('first output'),
    structured({ score: 'high' }),
    reply('second output'),
    structured('just a string'),
    reply('third output'),
    failedReply,
    failedReply,
  ];
  await withEvaluators({ primary: { report: { files: REPORT_FILES, cases } }, secondary: { judge: JUDGE } }, responses, async ({ store, invocations }) => {
    const ran = await run(['eval', 'report']);
    assert.equal(ran.exitCode, 0, ran.stderr);

    const output = lines(ran.stdout);
    assert.equal(output.length, 3, 'the evaluation line, the header and one row');
    assert.deepEqual(cells(output[2]!).slice(0, 4), ['default', '4', '0', '0.00']);

    const prompts = await invocations();
    assert.equal(prompts.length, 7, 'case 1, judge, case 2, judge, case 3, judge, case 4');
    assert.deepEqual(prompts.map((prompt) => prompt.includes('JUDGE the answer') ? 'judge' : 'case'), ['case', 'judge', 'case', 'judge', 'case', 'judge', 'case']);

    const stored = await records(store);
    const judges = stored.filter((record) => record.requestName === 'judge');
    const caseRuns = stored.filter((record) => record.requestName === 'report');
    assert.equal(stored.length, 7);
    assert.equal(judges.length, 3);
    assert.equal(caseRuns.length, 4);
    assert.deepEqual(judges.map((record) => record.parentRunId), caseRuns.slice(0, 3).map((record) => record.runId));
    assert.deepEqual(judges.map((record) => record.status), ['success', 'success', 'provider_error']);
    assert.ok(judges.every((record) => record.evaluationId === undefined));
    assert.notEqual(caseRuns[3]!.status, 'success');
    for (const record of stored) {
      const own = (await signals(store, record.runId)).filter((signal) => signal.metric === 'eval.score' || signal.metric === 'eval.pass');
      assert.deepEqual(own, [], `${record.requestName} ${record.runId} has no eval.score or eval.pass signal`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// the configuration check
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0041-10000000_TC-EVALUATOR-CONFIG-ERRORS
test('WI-0041-10000000_TC-EVALUATOR-CONFIG-ERRORS an evaluator that cannot be found, has no output schema or yields no numeric score, and a case file that does not validate against the version it names, are configuration_errors before any run', async () => {
  const judgeWith = (outputSchema: object | undefined): Bundle => ({
    files: { 'prompt.md': 'JUDGE $${subject}$$ $${answer}$$', 'parameters.schema.json': JUDGE_PARAMETERS_SCHEMA, ...(outputSchema === undefined ? {} : { 'outputSchema.json': outputSchema }) },
  });
  const evaluatedBy = (request: string, grader: object = { type: 'evaluator', request, parameters: { subject: { from: 'case', parameter: 'topic' }, answer: { from: 'output' } } }): Bundle => ({
    files: REPORT_FILES,
    // The valid case `a` sorts before the invalid case `z`: a check at run time instead of before the run would run `a` first.
    cases: { a: v1Case({ topic: 'x' }, { type: 'equals', expected: 1 }), z: v2Case({ topic: 'x' }, grader) },
  });
  const properties = (score: object, rationale?: object): object => ({ ...SCORE_SCHEMA, properties: { score, ...(rationale === undefined ? {} : { rationale }) } });

  const primary: Record<string, Bundle> = {
    'bad-missing': evaluatedBy('judge-missing'),
    'bad-noschema': evaluatedBy('judge-noschema'),
    'bad-notrequired': evaluatedBy('judge-notrequired'),
    'bad-stringscore': evaluatedBy('judge-stringscore'),
    'bad-numrationale': evaluatedBy('judge-numrationale'),
    'bad-v1': {
      files: REPORT_FILES,
      cases: { a: v1Case({ topic: 'x' }, { type: 'equals', expected: 1 }), z: v1Case({ topic: 'x' }, JUDGE_GRADER) },
    },
    'bad-norequest': evaluatedBy('unused', { type: 'evaluator', parameters: { answer: { from: 'output' } } }),
    'good-integer': {
      files: REPORT_FILES,
      cases: { a: v2Case({ topic: 'x' }, { type: 'evaluator', request: 'judge-integer', parameters: { subject: { from: 'case', parameter: 'topic' }, answer: { from: 'output' } } }) },
    },
  };
  const secondary: Record<string, Bundle> = {
    'judge-noschema': judgeWith(undefined),
    'judge-notrequired': judgeWith({ ...SCORE_SCHEMA, required: ['rationale'] }),
    'judge-stringscore': judgeWith(properties({ type: 'string' })),
    'judge-numrationale': judgeWith(properties({ type: 'number' }, { type: 'number' })),
    'judge-integer': judgeWith({ type: 'object', required: ['score'], properties: { score: { type: 'integer' } } }),
  };
  const responses = [reply('case output', { input: 1, output: 1 }), structured({ score: 3 })];
  await withEvaluators({ primary, secondary }, responses, async ({ runs, invocations }) => {
    const seeded = await snapshot(runs);

    const invalid: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['bad-missing', ['z.json', 'judge-missing']],
      ['bad-noschema', ['z.json', 'judge-noschema']],
      ['bad-notrequired', ['z.json', 'judge-notrequired']],
      ['bad-stringscore', ['z.json', 'judge-stringscore']],
      ['bad-numrationale', ['z.json', 'judge-numrationale']],
      ['bad-v1', ['z.json']],
      ['bad-norequest', ['z.json']],
    ];
    for (const [request, named] of invalid) {
      const ran = await run(['eval', request]);
      assert.equal(ran.exitCode, 1, request);
      assert.equal(ran.stdout, '', request);
      const error = JSON.parse(ran.stderr) as { status: string; errors: Array<{ code: string; phase: string; message: string }> };
      assert.equal(error.status, 'configuration_error', request);
      assert.equal(error.errors.length, 1, request);
      for (const name of named) assert.ok(error.errors[0]!.message.includes(name), `${request}: the message names ${name}: ${error.errors[0]!.message}`);
      assert.equal((await invocations()).length, 0, `${request} invokes nothing`);
      assert.deepEqual(await snapshot(runs), seeded, `${request} writes nothing`);
    }

    // An integer score without a rationale, in the other configured directory, passes the check and is run.
    const accepted = await run(['eval', 'good-integer']);
    assert.equal(accepted.exitCode, 0, accepted.stderr);
    const prompts = await invocations();
    assert.equal(prompts.length, 2);
    assert.ok(prompts[0]!.includes('Report on x.'));
    assert.ok(prompts[1]!.includes('JUDGE'));
  });
});

// SDLC-TEST-CASE: WI-0041-10000000_TC-EVALUATOR-DEFAULT-VARIANT
test('WI-0041-10000000_TC-EVALUATOR-DEFAULT-VARIANT an evaluator with a variants file is checked and run with its default variant, whatever the policy selects', async () => {
  // The bundle's own output schema yields no score; the `base` variant names one that does. The split gives `alt` all the weight.
  const splitJudge: Bundle = {
    files: {
      'prompt.md': 'BASE JUDGE of $${subject}$$: $${answer}$$',
      'alt.prompt.md': 'ALT JUDGE of $${subject}$$: $${answer}$$',
      'parameters.schema.json': JUDGE_PARAMETERS_SCHEMA,
      'outputSchema.json': { type: 'object', properties: { other: { type: 'string' } } },
      'base.outputSchema.json': SCORE_SCHEMA,
      'variants.json': {
        schema: 'https://schemas.handschuh.dev/llm/request-variants/v2',
        default: 'base',
        policy: { type: 'split', weights: { alt: 100, base: 0 } },
        variants: {
          base: { outputSchemaFile: 'judge.base.outputSchema.json' },
          alt: { promptFile: 'judge.alt.prompt.md', outputSchemaFile: 'judge.base.outputSchema.json' },
        },
      },
    },
  };
  const report: Bundle = { files: REPORT_FILES, cases: { a: v2Case({ topic: 'topic-a' }, JUDGE_GRADER) } };
  await withEvaluators({ primary: { report }, secondary: { judge: splitJudge } }, [reply('the output'), structured({ score: 1 })], async ({ store, invocations }) => {
    const ran = await run(['eval', 'report']);
    assert.equal(ran.exitCode, 0, ran.stderr);
    const prompts = await invocations();
    assert.equal(prompts.length, 2);
    assert.ok(prompts[1]!.includes('BASE JUDGE of topic-a: the output'), 'the prompt of the default variant, not the one the split selects');
    const [caseRun, judge] = await records(store) as [RunRecord, RunRecord];
    assert.equal(judge.requestName, 'judge');
    assert.equal(judge.parentRunId, caseRun.runId);
    assert.equal(judge.variant?.name, 'base');
    const scores = (await signals(store, caseRun.runId)).filter((signal) => signal.metric === 'eval.score');
    assert.deepEqual(scores.map((signal) => signal.value), [1]);
  });
});

// ---------------------------------------------------------------------------------------------
// documentation
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0041-10000000_TC-DOCUMENTATION
test('WI-0041-10000000_TC-DOCUMENTATION README.md and SKILL.md describe the evaluator grader', async () => {
  const required = [
    'schemas/eval-case/v2/eval-case.schema.json',
    'evaluator',
    '"from": "case"',
    '"from": "output"',
    'score',
    'rationale',
    'configuration_error',
    'parentRunId',
    'eval.score',
    'sourceId',
  ];
  for (const file of ['README.md', 'SKILL.md']) {
    const text = await readFile(join(repositoryRoot, file), 'utf8');
    for (const part of required) assert.ok(text.includes(part), `${file} contains ${part}`);
  }
});
