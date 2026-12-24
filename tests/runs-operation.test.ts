import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { RUN_SUMMARY_SCHEMA, selectRuns, summarizeRuns, type RunFilter, type RunRecord, type RunSummaryGroup, type RunSummaryGrouping } from '../src/index.js';
import { RunStoreFactory, type RunStore } from '../src/run-store.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const V1 = 'https://schemas.handschuh.dev/llm/run-record/v1';
const V5 = 'https://schemas.handschuh.dev/llm/run-record/v5';
const SUMMARY_ID = 'https://schemas.handschuh.dev/llm/run-summary/v2';

type Json = Record<string, any>;

/** FIX-RECORDS: a run record; the overrides replace members as they are. */
function record(runId: string, minute: number, overrides: Json = {}): Json {
  return {
    schema: V1,
    runId,
    tags: {},
    inputDigest: null,
    provider: 'claude',
    model: 'm1',
    attempts: 1,
    failedAttempts: 0,
    correctionRetries: 0,
    toolRounds: 0,
    toolCalls: 0,
    stopReason: null,
    startedAt: `2026-06-10T10:${String(minute).padStart(2, '0')}:00.000Z`,
    durationMs: 10,
    usage: {},
    cost: { amount: null, currency: null, source: 'unknown' },
    status: 'success',
    schemaValid: null,
    errorCodes: [],
    ...overrides,
  };
}

/** FIX-RECORDS: a record of the operation `operationId`, which only a run-record/v5 document holds. */
function operationRecord(runId: string, minute: number, operationId: string, overrides: Json = {}): Json {
  return record(runId, minute, { schema: V5, operationId, ...overrides });
}

const reported = (amount: number): Json => ({ amount, currency: 'USD', source: 'reported' });

/** Two runs of `op-a` (one failed), one of `op-b` and one without an operation, in the order they started. */
const filterRecords = (): Json[] => [
  operationRecord('a-success', 1, 'op-a'),
  operationRecord('a-failed', 2, 'op-a', { status: 'provider_error' }),
  operationRecord('b-success', 3, 'op-b'),
  record('none', 4),
];

/** The records of WI-0074_REQ_002_AC_001. */
const groupingRecords = (): Json[] => [
  operationRecord('a-1', 1, 'op-a', { usage: { inputTokens: 100 }, cost: reported(0.25) }),
  operationRecord('a-2', 2, 'op-a', { usage: { inputTokens: 200 }, cost: reported(0.5) }),
  operationRecord('b-1', 3, 'op-b', { usage: { inputTokens: 400 }, cost: reported(1) }),
  record('none-1', 4, { usage: { inputTokens: 800 } }),
];

/** The four records of one agent run of three rounds, all of the operation `op-a`, and one run of `op-b`. */
const agentRunRecords = (): Json[] => {
  const round = (runId: string, minute: number, input: number, cost: number): Json =>
    operationRecord(runId, minute, 'op-a', { parentRunId: 'agent', toolCallDetails: [], usage: { inputTokens: input }, cost: reported(cost) });
  return [
    round('round-1', 1, 100, 0.25),
    round('round-2', 2, 150, 0.5),
    round('round-3', 3, 250, 0.125),
    operationRecord('agent', 4, 'op-a', { aggregatesChildRuns: true, toolRounds: 2, usage: { inputTokens: 500 }, cost: reported(0.875) }),
    operationRecord('other', 5, 'op-b', { usage: { inputTokens: 40 }, cost: reported(0.5) }),
  ];
};

/**
 * FIX-RUN-STORE: a jsonl run store under a temporary directory that holds `records`, selected through the environment with
 * HOME in that directory; the environment and the directory are restored and removed afterwards.
 */
async function withStore<T>(records: readonly Json[], operation: (store: RunStore) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), 'llm-runs-operation-'));
  const names = ['HOME', 'LLM_CONFIG', 'LLM_CHAT_ID', 'LLM_RUN_STORE', 'LLM_RUN_STORE_ROOT'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    const root = join(base, 'runs');
    Object.assign(process.env, { HOME: base, LLM_RUN_STORE: 'jsonl', LLM_RUN_STORE_ROOT: root });
    delete process.env.LLM_CONFIG;
    delete process.env.LLM_CHAT_ID;
    const store = RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
    for (const entry of records) await store.append(entry as unknown as RunRecord);
    return await operation(store);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(base, { recursive: true, force: true });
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

/** Run `llm`, expect success with nothing on stderr, and return stdout. */
async function output(args: readonly string[]): Promise<string> {
  const result = await run(args);
  assert.deepEqual([result.exitCode, result.stderr], [0, ''], args.join(' '));
  return result.stdout;
}

const jsonLines = (text: string): Json[] => text.split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as Json);

/** The document `summarizeRuns` returns for these records, as JSON holds it. */
const summaryOf = (records: readonly Json[], by: RunSummaryGrouping): Json =>
  JSON.parse(JSON.stringify(summarizeRuns(records as unknown as RunRecord[], by))) as Json;

// SDLC-TEST-CASE: WI-0074-10000000_TC-OPERATION-FILTER
test('WI-0074-10000000_TC-OPERATION-FILTER selectRuns and the three commands select the runs of one operation', async () => {
  const records = filterRecords();
  const [aSuccess, aFailed, bSuccess] = records;
  await withStore(records, async (store) => {
    const selected = async (filter: RunFilter): Promise<unknown> => (await selectRuns(store, filter)).runs;
    assert.deepEqual(await selected({ operationId: 'op-a' }), [aFailed, aSuccess]);
    assert.deepEqual(await selected({ operationId: 'op-a', status: 'success' }), [aSuccess]);
    assert.deepEqual(await selected({ operationId: 'op-z' }), []);

    assert.deepEqual(jsonLines(await output(['runs', '--operation', 'op-a', '--format=jsonl'])), [aFailed, aSuccess]);
    assert.deepEqual(jsonLines(await output(['runs', '--operation=op-a', '--format=jsonl'])), [aFailed, aSuccess]);
    const listed = jsonLines(await output(['runs', '--operation', 'op-b', '--format=jsonl']));
    assert.deepEqual(listed, [bSuccess]);

    const exported = jsonLines(await output(['runs', 'export', '--operation', 'op-b']));
    assert.deepEqual(exported.filter((envelope) => envelope.kind === 'run').map((envelope) => envelope.run), listed);

    const summary = JSON.parse(await output(['runs', 'summary', '--operation', 'op-a', '--by', 'model', '--format=json'])) as Json;
    assert.deepEqual(summary, summaryOf([aFailed!, aSuccess!], 'model'));
  });
});

// SDLC-TEST-CASE: WI-0074-10000000_TC-OPERATION-USAGE-ERRORS
test('WI-0074-10000000_TC-OPERATION-USAGE-ERRORS --operation without a value or given twice is a usage error of each command', async () => {
  await withStore(filterRecords(), async () => {
    for (const command of [['runs'], ['runs', 'summary', '--by', 'model'], ['runs', 'export']]) {
      for (const [options, problem] of [
        [['--operation'], '--operation requires a value.'],
        [['--operation', 'a', '--operation', 'b'], '--operation may be given once.'],
      ] as const) {
        const args = [...command, ...options];
        const result = await run(args);
        assert.deepEqual([result.exitCode, result.stdout], [2, ''], args.join(' '));
        const envelope = JSON.parse(result.stderr) as { status: string; errors: { code: string; message: string }[] };
        assert.equal(envelope.status, 'input_invalid', args.join(' '));
        assert.equal(envelope.errors[0]!.code, 'REQUEST_INVALID', args.join(' '));
        // An unknown option gets the same envelope, so the message says that --operation is a known one.
        assert.ok(envelope.errors[0]!.message.endsWith(problem), `${args.join(' ')}: ${envelope.errors[0]!.message}`);
      }
    }
  });
});

// SDLC-TEST-CASE: WI-0074-10000000_TC-GROUP-BY-OPERATION
test('WI-0074-10000000_TC-GROUP-BY-OPERATION summarizeRuns and llm runs summary total the runs of each operation separately', async () => {
  const records = groupingRecords();
  const document = summaryOf(records, 'operation');
  assert.equal(document.by, 'operation');
  const groups = document.groups as RunSummaryGroup[];
  assert.deepEqual(groups.map((group) => [group.key, group.runs, group.tokens.input.sum, group.cost]), [
    ['op-a', 2, 300, { sums: { USD: 0.75 }, unknownRuns: 0 }],
    ['op-b', 1, 400, { sums: { USD: 1 }, unknownRuns: 0 }],
    [null, 1, 800, { sums: {}, unknownRuns: 1 }],
  ]);

  await withStore(records, async () => {
    assert.deepEqual(JSON.parse(await output(['runs', 'summary', '--by', 'operation', '--format=json'])), document);
    const [header, ...rows] = (await output(['runs', 'summary', '--by', 'operation'])).trimEnd().split('\n');
    assert.equal(header!.split(/\s+/u)[0], 'KEY');
    assert.deepEqual(rows.map((row) => row.split(/\s+/u)[0]), ['op-a', 'op-b', '-']);
  });
});

// SDLC-TEST-CASE: WI-0074-10000000_TC-SUMMARY-SCHEMA
test('WI-0074-10000000_TC-SUMMARY-SCHEMA run-summary/v2 admits the grouping operation and keeps its identifier and its other constraints', async () => {
  const schema = JSON.parse(await readFile(join(repositoryRoot, 'schemas/run-summary/v2/run-summary.schema.json'), 'utf8')) as Json;
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  assert.equal(schema.$id, SUMMARY_ID);
  assert.equal(schema.$id, RUN_SUMMARY_SCHEMA);
  assert.ok(Array.isArray(schema.examples) && schema.examples.length > 0, 'the schema carries examples');
  for (const example of schema.examples as unknown[]) assert.equal(validate(example), true, JSON.stringify(validate.errors));

  const grouped = summaryOf(groupingRecords(), 'operation');
  for (const document of [grouped, summaryOf([], 'operation'), summaryOf(groupingRecords(), 'model')]) {
    assert.equal(validate(document), true, `${String(document.by)}: ${JSON.stringify(validate.errors)}`);
  }
  for (const by of ['operations', 'day']) assert.equal(validate({ ...grouped, by }), false, by);
});

// SDLC-TEST-CASE: WI-0074-10000000_TC-AGENT-RUN-ONCE
test('WI-0074-10000000_TC-AGENT-RUN-ONCE an agent run whose records carry one operation is selected whole and totalled once', async () => {
  await withStore(agentRunRecords(), async () => {
    const listed = jsonLines(await output(['runs', '--operation', 'op-a', '--format=jsonl']));
    assert.deepEqual(listed.map((entry) => entry.runId), ['agent', 'round-3', 'round-2', 'round-1']);

    const groupsOf = async (args: readonly string[]): Promise<RunSummaryGroup[]> =>
      (JSON.parse(await output(['runs', 'summary', ...args, '--format=json'])) as { groups: RunSummaryGroup[] }).groups;
    const byOperation = await groupsOf(['--by', 'operation']);
    assert.deepEqual(byOperation.map((group) => group.key), ['op-a', 'op-b']);
    const [opA, opB] = byOperation;
    assert.equal(opA!.runs, 4);
    assert.deepEqual(opA!.tokens.input, { sum: 500, mean: 500 / 3 });
    assert.deepEqual(opA!.cost, { sums: { USD: 0.875 }, unknownRuns: 0 });
    assert.equal(opB!.runs, 1);
    assert.equal(opB!.tokens.input.sum, 40);
    assert.deepEqual(opB!.cost.sums, { USD: 0.5 });

    const byProvider = await groupsOf(['--operation', 'op-a', '--by', 'provider']);
    assert.equal(byProvider.length, 1);
    assert.deepEqual([byProvider[0]!.runs, byProvider[0]!.tokens, byProvider[0]!.cost], [opA!.runs, opA!.tokens, opA!.cost]);
  });
});

// SDLC-TEST-CASE: WI-0074-10000000_TC-HELP-AND-DOCUMENTATION
test('WI-0074-10000000_TC-HELP-AND-DOCUMENTATION the help and the documentation name the option and the grouping', async () => {
  const help = await output(['runs', '-h']);
  // The line of the option list: the usage line of `llm runs export`, printed above it, names the option too.
  assert.ok(help.split('\n').some((line) => line.trim().startsWith('--operation <id>')), 'llm runs -h describes --operation <id>');

  const docs = join(repositoryRoot, 'docs');
  const files = ['README.md', 'SKILL.md', ...(existsSync(docs) ? (await readdir(docs)).filter((name) => name.endsWith('.md')).map((name) => join('docs', name)) : [])];
  const texts = new Map(await Promise.all(files.map(async (file) => [file, await readFile(join(repositoryRoot, file), 'utf8')] as const)));
  const reference = texts.get(join('docs', 'run-records.md')) ?? texts.get('README.md')!;
  assert.ok(reference.includes('--operation <id>'), 'the reference of llm runs names --operation <id>');
  assert.ok(texts.get('SKILL.md')!.includes('--operation'), 'SKILL.md names --operation');
  const all = [...texts.values()];
  assert.ok(all.some((text) => text.includes('--by request|variant|model|provider|operation|tag:<key>')), 'a document lists the groupings with operation');
  assert.ok(all.every((text) => !text.includes('--by request|variant|model|provider|tag:<key>')), 'no document lists the groupings without operation');
});
