import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { RUN_SUMMARY_SCHEMA, summarizeRuns, type RunRecord, type RunSummaryGroup, type Signal } from '../src/index.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = resolve(repositoryRoot, 'tests/fixtures/fake-claude.mjs');
const V1 = 'https://schemas.handschuh.dev/llm/run-record/v1';
const V4 = 'https://schemas.handschuh.dev/llm/run-record/v4';
const V5 = 'https://schemas.handschuh.dev/llm/run-record/v5';

type Json = Record<string, any>;

/** FIX-RECORDS: a run record; the overrides replace members as they are. */
function record(runId: string, overrides: Json = {}): Json {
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
    startedAt: '2026-06-10T10:00:00.000Z',
    durationMs: 10,
    usage: {},
    cost: { amount: null, currency: null, source: 'unknown' },
    status: 'success',
    schemaValid: null,
    errorCodes: [],
    ...overrides,
  };
}

const reported = (amount: number): Json => ({ amount, currency: 'USD', source: 'reported' });
const UNKNOWN = { amount: null, currency: null, source: 'unknown' };
const usage = (inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number): Json => ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });

/**
 * FIX-RECORDS: the four records of one agent run of three rounds, as `llm agent` appends them: the three child records
 * of the rounds, then the run's own record, marked `aggregatesChildRuns`, whose usage and cost are their sums. With
 * `thirdCostUnknown` the third round reports no cost, so the sum of the agent record is unknown too.
 */
function agentRunRecords(thirdCostUnknown = false): Json[] {
  const round = (runId: string, overrides: Json): Json => record(runId, { schema: V4, parentRunId: 'agent', toolCallDetails: [], status: 'tool_calls_pending', ...overrides });
  return [
    round('round-1', { durationMs: 10, usage: usage(100, 10, 3, 6), cost: reported(0.25) }),
    round('round-2', { durationMs: 20, usage: usage(150, 15, 3, 6), cost: reported(0.5) }),
    round('round-3', { durationMs: 30, usage: usage(250, 25, 3, 6), cost: thirdCostUnknown ? UNKNOWN : reported(0.125), status: 'success' }),
    record('agent', { schema: V5, aggregatesChildRuns: true, durationMs: 100, toolRounds: 2, usage: usage(500, 50, 9, 18), cost: thirdCostUnknown ? UNKNOWN : reported(0.875) }),
  ];
}

function onlyGroup(records: readonly Json[], by: 'provider' | 'model', signals: readonly Signal[] = []): RunSummaryGroup {
  const document = summarizeRuns(records as unknown as RunRecord[], by, signals);
  assert.equal(document.groups.length, 1);
  return document.groups[0]!;
}

// SDLC-TEST-CASE: WI-0059-10000000_TC-AGENT-RUN-SPEND
test('WI-0059-10000000_TC-AGENT-RUN-SPEND summarizeRuns counts the tokens and cost of an agent run once', () => {
  const group = onlyGroup(agentRunRecords(), 'provider');
  assert.deepEqual(group.tokens, {
    input: { sum: 500, mean: 500 / 3 },
    output: { sum: 50, mean: 50 / 3 },
    cacheRead: { sum: 9, mean: 3 },
    cacheWrite: { sum: 18, mean: 6 },
  });
  assert.deepEqual(group.cost, { sums: { USD: 0.875 }, unknownRuns: 0 });

  assert.deepEqual(onlyGroup(agentRunRecords(true), 'provider').cost, { sums: { USD: 0.75 }, unknownRuns: 1 });
});

// SDLC-TEST-CASE: WI-0059-10000000_TC-OTHER-RECORDS
test('WI-0059-10000000_TC-OTHER-RECORDS summarizeRuns counts evaluator runs and unmarked records as before', () => {
  const group = onlyGroup([
    record('evaluated', { evaluationId: 'evaluation-1', usage: usage(100, 10, 4, 8), cost: reported(0.5) }),
    record('evaluator', { parentRunId: 'evaluated', usage: usage(20, 6, 2, 4), cost: reported(0.25) }),
    record('operation', { schema: V5, operationId: 'operation-1', usage: usage(3, 2, 3, 3), cost: reported(0.125) }),
  ], 'model');
  assert.deepEqual(group.tokens, {
    input: { sum: 123, mean: 41 },
    output: { sum: 18, mean: 6 },
    cacheRead: { sum: 9, mean: 3 },
    cacheWrite: { sum: 15, mean: 5 },
  });
  assert.deepEqual(group.cost, { sums: { USD: 0.875 }, unknownRuns: 0 });
});

// SDLC-TEST-CASE: WI-0059-10000000_TC-AGENT-RUN-COUNTS
test('WI-0059-10000000_TC-AGENT-RUN-COUNTS summarizeRuns counts the agent record and each round in runs, failures, latency and metrics', () => {
  const signal: Signal = { schema: 'https://schemas.handschuh.dev/llm/signal/v1', runId: 'agent', metric: 'consumer.accepted', value: 1, source: 'consumer', recordedAt: '2026-06-10T11:00:00.000Z' };
  const group = onlyGroup(agentRunRecords(), 'provider', [signal]);
  assert.equal(group.runs, 4);
  assert.equal(group.failures, 2);
  assert.equal(group.failureRate, 0.5);
  assert.deepEqual(group.latencyMs, { p50: 20, p90: 100, p99: 100 });
  assert.deepEqual(group.metrics, { 'consumer.accepted': { count: 1, mean: 1, min: 1, max: 1, runShare: 0.25 } });
});

// SDLC-TEST-CASE: WI-0059-10000000_TC-AGGREGATE-ALONE
test('WI-0059-10000000_TC-AGGREGATE-ALONE an agent record selected without its rounds counts as a run with no tokens and no cost', async () => {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  const validate = ajv.compile(JSON.parse(await readFile(join(repositoryRoot, 'schemas/run-summary/v2/run-summary.schema.json'), 'utf8')) as Json);
  const none = { sum: 0, mean: null };
  for (const thirdCostUnknown of [false, true]) {
    const alone = agentRunRecords(thirdCostUnknown).filter((entry) => entry.aggregatesChildRuns === true);
    assert.equal(alone.length, 1);
    assert.equal(alone[0]!.cost.source, thirdCostUnknown ? 'unknown' : 'reported');
    const document = summarizeRuns(alone as unknown as RunRecord[], 'provider');
    assert.equal(document.schema, RUN_SUMMARY_SCHEMA);
    assert.equal(document.groups.length, 1);
    const group = document.groups[0]!;
    assert.equal(group.runs, 1);
    assert.deepEqual(group.tokens, { input: none, output: none, cacheRead: none, cacheWrite: none });
    assert.deepEqual(group.cost, { sums: {}, unknownRuns: 0 });
    assert.equal(validate(document), true, JSON.stringify(validate.errors));
  }
});

/** FIX-FAKE-CLAUDE: a reply envelope of the claude CLI that reports the usage and the cost of its call. */
function reply(structuredOutput: Json, input: number, output: number, cost: number): Json {
  return { stdout: { subtype: 'success', is_error: false, structured_output: structuredOutput, usage: { input_tokens: input, output_tokens: output }, total_cost_usd: cost } };
}

const listReply = (id: string, input: number, output: number, cost: number): Json =>
  reply({ decision: 'continue', toolCalls: [{ id, name: 'list_directory', arguments: { path: '.' } }] }, input, output, cost);

/**
 * FIX-RUN-STORE and FIX-FAKE-CLAUDE: a temporary directory that holds HOME, a workspace and an empty jsonl run store, with
 * the fake claude CLI replying to the three rounds of one agent run; the environment and the directory are restored and
 * removed afterwards.
 */
async function withAgentFixture<T>(operation: (base: string, workspace: string) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), 'llm-summary-agent-'));
  const names = ['HOME', 'LLM_CONFIG', 'LLM_CHAT_ID', 'LLM_RUN_STORE', 'LLM_RUN_STORE_ROOT', 'LLM_CLAUDE_EXECUTABLE', 'FAKE_CLAUDE_RESPONSES', 'FAKE_CLAUDE_LOG'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    const workspace = join(base, 'workspace');
    await mkdir(workspace);
    const responses = join(base, 'responses.json');
    await writeFile(responses, JSON.stringify([
      listReply('c1', 100, 10, 0.25),
      listReply('c2', 200, 20, 0.5),
      reply({ decision: 'stop', output: 'All done.' }, 300, 30, 0.125),
    ]));
    Object.assign(process.env, {
      HOME: base,
      LLM_RUN_STORE: 'jsonl',
      LLM_RUN_STORE_ROOT: join(base, 'runs'),
      LLM_CLAUDE_EXECUTABLE: FAKE,
      FAKE_CLAUDE_RESPONSES: responses,
      FAKE_CLAUDE_LOG: join(base, 'invocations.jsonl'),
    });
    delete process.env.LLM_CONFIG;
    delete process.env.LLM_CHAT_ID;
    return await operation(base, workspace);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(base, { recursive: true, force: true });
  }
}

/** Run `llm` in `cwd` with the given arguments and capture what it prints. */
async function run(args: readonly string[], cwd: string): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
  const originalDirectory = process.cwd();
  process.chdir(cwd);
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
    process.chdir(originalDirectory);
  }
}

// SDLC-TEST-CASE: WI-0059-10000000_TC-CLI-AGENT-RUN
test('WI-0059-10000000_TC-CLI-AGENT-RUN llm runs summary reports the spend of a recorded agent run once, in json and in the table', async () => {
  await withAgentFixture(async (base, workspace) => {
    const agent = await run(['agent', 'Look around.', '--workspace', workspace], base);
    assert.equal(agent.exitCode, 0, agent.stderr);

    const json = await run(['runs', 'summary', '--by', 'provider', '--format=json'], base);
    assert.deepEqual([json.exitCode, json.stderr], [0, '']);
    const document = JSON.parse(json.stdout) as { groups: RunSummaryGroup[] };
    assert.equal(document.groups.length, 1);
    const group = document.groups[0]!;
    assert.equal(group.runs, 4);
    assert.equal(group.failures, 2);
    assert.deepEqual(group.tokens.input, { sum: 600, mean: 200 });
    assert.deepEqual(group.tokens.output, { sum: 60, mean: 20 });
    assert.deepEqual(group.cost, { sums: { USD: 0.875 }, unknownRuns: 0 });

    const table = await run(['runs', 'summary', '--by', 'provider'], base);
    assert.deepEqual([table.exitCode, table.stderr], [0, '']);
    const [header, line, ...rest] = table.stdout.trimEnd().split('\n');
    assert.deepEqual(rest, []);
    const cells = line!.split(/\s{2,}/u);
    const row = Object.fromEntries(header!.split(/\s{2,}/u).map((column, index) => [column, cells[index]]));
    assert.deepEqual(
      [row.KEY, row.RUNS, row.FAILURES, row.INPUT_SUM, row.INPUT_MEAN, row.OUTPUT_SUM, row.OUTPUT_MEAN, row.COST, row.UNKNOWN_COST_RUNS],
      ['claude', '4', '2', '600', '200', '60', '20', 'USD=0.875', '0'],
    );
  });
});
