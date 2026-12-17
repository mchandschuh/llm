import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
// Looked up at call time, so the file also loads against a source that has no run summary yet.
import * as library from '../src/index.js';
import { RunStoreFactory, type RunStore } from '../src/run-store.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUN_RECORD_ID = 'https://schemas.handschuh.dev/llm/run-record/v1';
const RUN_SUMMARY_ID = 'https://schemas.handschuh.dev/llm/run-summary/v2';
const DIGEST_1 = '1'.repeat(64);
const DIGEST_2 = '2'.repeat(64);
const DIGEST_3 = '3'.repeat(64);

type Record_ = Record<string, any>;

interface RunFilterShape {
  requestName?: string;
  variant?: string;
  model?: string;
  provider?: string;
  status?: string;
  tags?: Record<string, string>;
  since?: Date;
  until?: Date;
  limit?: number;
}

const summaryLibrary = library as unknown as {
  percentile: (values: readonly number[], p: number) => number | null;
  rate: (count: number, total: number) => number | null;
  summarizeRuns: (records: readonly Record_[], by: string) => Record_;
  RUN_SUMMARY_SCHEMA: string;
  selectRuns: (store: RunStore, filter?: RunFilterShape) => Promise<{ runs: readonly Record_[]; invalid: readonly Record_[] }>;
};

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

/** FIX-RUN-STORE: an empty temporary directory, isolated from the user's HOME and configuration. */
async function withRoot<T>(operation: (root: string, base: string) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), 'llm-runs-summary-'));
  const previous = { HOME: process.env.HOME, LLM_CONFIG: process.env.LLM_CONFIG, LLM_RUN_STORE: process.env.LLM_RUN_STORE, LLM_RUN_STORE_ROOT: process.env.LLM_RUN_STORE_ROOT };
  try {
    process.env.HOME = base;
    delete process.env.LLM_CONFIG;
    process.env.LLM_RUN_STORE = 'jsonl';
    const root = join(base, 'runs');
    process.env.LLM_RUN_STORE_ROOT = root;
    return await operation(root, base);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(base, { recursive: true, force: true });
  }
}

/** FIX-RUN-RECORDS: a run-record/v1 record; the overrides replace members as they are. */
function record(runId: string, startedAt: string, overrides: Record_ = {}): Record_ {
  return {
    schema: RUN_RECORD_ID,
    runId,
    tags: {},
    inputDigest: null,
    provider: null,
    model: null,
    attempts: 1,
    failedAttempts: 0,
    correctionRetries: 0,
    toolRounds: 0,
    toolCalls: 0,
    stopReason: null,
    startedAt,
    durationMs: 12,
    usage: {},
    cost: { amount: null, currency: null, source: 'unknown' },
    status: 'success',
    schemaValid: null,
    errorCodes: [],
    ...overrides,
  };
}

const reported = (amount: number, currency: string): Record_ => ({ amount, currency, source: 'reported' });

function storeOf(root: string): RunStore {
  return RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
}

async function seed(root: string, records: readonly Record_[]): Promise<void> {
  const store = storeOf(root);
  for (const entry of records) await store.append(entry as never);
}

const lines = (text: string): string[] => text.split('\n').filter((line) => line !== '');

async function filesUnder(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const name of await readdir(root).catch(() => [] as string[])) files.set(name, await readFile(join(root, name), 'utf8'));
  return files;
}

async function appendRaw(root: string, day: string, rawLines: readonly string[]): Promise<number[]> {
  const path = join(root, `${day}.jsonl`);
  const before = (await readFile(path, 'utf8').catch(() => '')).split('\n').length - 1;
  await appendFile(path, rawLines.map((line) => `${line}\n`).join(''));
  return rawLines.map((_line, index) => before + index + 1);
}

/** FIX-RUN-SUMMARY-SCHEMA */
async function loadSchema(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(repositoryRoot, 'schemas/run-summary/v2/run-summary.schema.json'), 'utf8')) as Record<string, unknown>;
}

async function compileSchema(): Promise<(value: unknown) => boolean> {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  return ajv.compile(await loadSchema()) as (value: unknown) => boolean;
}

/** The five records of WI-0035_REQ_002_AC_001: one model, statuses, usage, costs and durations as stated there. */
function metricRecords(): Record_[] {
  const base = { model: 'm1' };
  return [
    record('run-1', '2026-06-10T10:00:00.000Z', { ...base, status: 'success', usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 8 }, cost: reported(0.5, 'USD'), durationMs: 40 }),
    record('run-2', '2026-06-10T11:00:00.000Z', { ...base, status: 'success', usage: { inputTokens: 200, outputTokens: 20 }, cost: reported(0.25, 'USD'), durationMs: 10 }),
    record('run-3', '2026-06-10T12:00:00.000Z', { ...base, status: 'provider_error', usage: { inputTokens: 300, outputTokens: 30 }, cost: reported(0.5, 'EUR'), durationMs: 30 }),
    record('run-4', '2026-06-10T13:00:00.000Z', { ...base, status: 'tool_calls_pending', usage: { inputTokens: 400 }, durationMs: 50 }),
    record('run-5', '2026-06-10T14:00:00.000Z', { ...base, status: 'output_invalid', usage: { inputTokens: 500 }, durationMs: 20 }),
  ];
}

/** Records that differ in requestName, variant, model, provider and the tag `team`, each value missing on some. */
function groupingRecords(): Record_[] {
  return [
    record('run-a', '2026-06-10T10:00:00.000Z', { requestName: 'beta', variant: { digest: DIGEST_2, name: 'concise' }, model: 'm2', provider: 'p1', tags: { team: 'core' } }),
    record('run-b', '2026-06-10T11:00:00.000Z', { requestName: 'alpha', variant: { digest: DIGEST_2 }, model: 'm1', provider: 'p2', tags: { team: 'ops' }, status: 'provider_error' }),
    record('run-c', '2026-06-10T12:00:00.000Z', { requestName: 'alpha', variant: { digest: DIGEST_1 }, model: 'm1', provider: null, tags: { team: 'core' } }),
    record('run-d', '2026-06-10T13:00:00.000Z', { model: null, provider: 'p1', tags: { other: 'x' } }),
    record('run-e', '2026-06-10T14:00:00.000Z', { requestName: 'gamma', model: 'm2', provider: 'p1', tags: { team: 'core' } }),
    record('run-f', '2026-06-10T15:00:00.000Z', { requestName: 'Beta', model: 'm1', provider: 'p2' }),
  ];
}

const keysOf = (document: Record_): (string | null)[] => document.groups.map((group: Record_) => group.key);
const runsOf = (document: Record_): number[] => document.groups.map((group: Record_) => group.runs);

// SDLC-TEST-CASE: WI-0035-10000000_TC-PERCENTILE-RATE
test('WI-0035-10000000_TC-PERCENTILE-RATE percentile is nearest-rank over unsorted values and null when empty; rate is null for a zero total', () => {
  const { percentile, rate } = summaryLibrary;
  const ten = [70, 10, 100, 40, 90, 20, 60, 30, 80, 50];
  assert.equal(percentile(ten, 50), 50);
  assert.equal(percentile(ten, 90), 90);
  assert.equal(percentile(ten, 99), 100);
  assert.deepEqual(ten, [70, 10, 100, 40, 90, 20, 60, 30, 80, 50], 'the input list is not reordered');
  const four = [3, 1, 4, 2];
  assert.equal(percentile(four, 50), 2);
  assert.equal(percentile(four, 90), 4);
  assert.equal(percentile(four, 99), 4);
  for (const p of [50, 90, 99]) assert.equal(percentile([7], p), 7);
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([], 99), null);
  assert.equal(rate(1, 4), 0.25);
  assert.equal(rate(0, 3), 0);
  assert.equal(rate(0, 0), null);
});

// SDLC-TEST-CASE: WI-0035-10000000_TC-SUMMARIZE-METRICS
test('WI-0035-10000000_TC-SUMMARIZE-METRICS summarizeRuns computes counts, failure rate, token sums and means, per-currency cost and latency percentiles of a group', () => {
  const document = summaryLibrary.summarizeRuns(metricRecords(), 'model');
  assert.equal(document.schema, RUN_SUMMARY_ID);
  assert.equal(document.by, 'model');
  assert.equal(document.groups.length, 1);
  assert.deepEqual(document.groups[0], {
    key: 'm1',
    runs: 5,
    failures: 3,
    failureRate: 0.6,
    tokens: {
      input: { sum: 1500, mean: 300 },
      output: { sum: 60, mean: 20 },
      cacheRead: { sum: 8, mean: 8 },
      cacheWrite: { sum: 0, mean: null },
    },
    cost: { sums: { USD: 0.75, EUR: 0.5 }, unknownRuns: 2 },
    latencyMs: { p50: 30, p90: 50, p99: 50 },
    metrics: {},
  });
});

// SDLC-TEST-CASE: WI-0035-10000000_TC-SUMMARIZE-GROUPING
test('WI-0035-10000000_TC-SUMMARIZE-GROUPING summarizeRuns groups by request, variant digest, model, provider and tag, orders the groups and puts missing values in the null group', () => {
  const records = groupingRecords();
  const expected: readonly (readonly [string, readonly (readonly [string | null, number])[]])[] = [
    ['request', [['Beta', 1], ['alpha', 2], ['beta', 1], ['gamma', 1], [null, 1]]],
    ['variant', [[DIGEST_1, 1], [DIGEST_2, 2], [null, 3]]],
    ['model', [['m1', 3], ['m2', 2], [null, 1]]],
    ['provider', [['p1', 3], ['p2', 2], [null, 1]]],
    ['tag:team', [['core', 3], ['ops', 1], [null, 2]]],
  ];
  for (const [by, groups] of expected) {
    const document = summaryLibrary.summarizeRuns(records, by);
    assert.equal(document.schema, summaryLibrary.RUN_SUMMARY_SCHEMA, by);
    assert.equal(document.by, by);
    assert.deepEqual(keysOf(document), groups.map(([key]) => key), by);
    assert.deepEqual(runsOf(document), groups.map(([, count]) => count), by);
  }
  const failed = summaryLibrary.summarizeRuns(records, 'request').groups.find((group: Record_) => group.key === 'alpha');
  assert.equal(failed?.failures, 1);
  assert.equal(failed?.failureRate, 0.5);
  for (const by of ['request', 'variant', 'model', 'provider', 'tag:team']) {
    assert.deepEqual(summaryLibrary.summarizeRuns([], by), { schema: summaryLibrary.RUN_SUMMARY_SCHEMA, by, groups: [] });
  }
  // A tag key is looked up as an own member of the tags, never on the prototype.
  assert.deepEqual(keysOf(summaryLibrary.summarizeRuns(records, 'tag:constructor')), [null]);
});

// SDLC-TEST-CASE: WI-0035-10000000_TC-SCHEMA
test('WI-0035-10000000_TC-SCHEMA run-summary/v1 is closed, its examples and every summarizeRuns result validate, and malformed documents are rejected', async () => {
  const schema = await loadSchema();
  const validate = await compileSchema();
  assert.equal(schema.$id, RUN_SUMMARY_ID);
  assert.equal(schema.$id, summaryLibrary.RUN_SUMMARY_SCHEMA);
  assert.ok(Array.isArray(schema.examples) && schema.examples.length > 0, 'the schema carries examples');
  for (const example of schema.examples as unknown[]) assert.equal(validate(example), true, JSON.stringify(example));

  const results = [
    summaryLibrary.summarizeRuns(metricRecords(), 'model'),
    ...['request', 'variant', 'model', 'provider', 'tag:team'].flatMap((by) => [summaryLibrary.summarizeRuns(groupingRecords(), by), summaryLibrary.summarizeRuns([], by)]),
  ];
  for (const result of results) assert.equal(validate(JSON.parse(JSON.stringify(result))), true, JSON.stringify(result));

  const valid = JSON.parse(JSON.stringify(summaryLibrary.summarizeRuns(metricRecords(), 'model'))) as Record_;
  assert.equal(validate(valid), true);
  const changed = (change: (document: Record_) => void): Record_ => {
    const copy = JSON.parse(JSON.stringify(valid)) as Record_;
    change(copy);
    return copy;
  };
  const rejected: readonly (readonly [string, Record_])[] = [
    ['top-level member', changed((d) => { d.extra = 1; })],
    ['group member', changed((d) => { d.groups[0].extra = 1; })],
    ['tokens member', changed((d) => { d.groups[0].tokens.extra = { sum: 0, mean: null }; })],
    ['token entry member', changed((d) => { d.groups[0].tokens.input.extra = 1; })],
    ['cost member', changed((d) => { d.groups[0].cost.extra = 1; })],
    ['latencyMs member', changed((d) => { d.groups[0].latencyMs.extra = 1; })],
    ['group without failures', changed((d) => { delete d.groups[0].failures; })],
    ['by tag:', changed((d) => { d.by = 'tag:'; })],
    ['by day', changed((d) => { d.by = 'day'; })],
    ['negative cost sum', changed((d) => { d.groups[0].cost.sums.USD = -0.5; })],
  ];
  for (const [name, document] of rejected) assert.equal(validate(document), false, name);
  assert.equal(validate(changed((d) => { d.groups[0].key = null; d.groups[0].tokens.cacheWrite.mean = null; })), true, 'a null key and a null mean are valid');
});

/** The header of the table: one name for each column, and the values of one group in the same order. */
const TABLE_HEADER = ['KEY', 'RUNS', 'FAILURES', 'FAILURE_RATE', 'INPUT_SUM', 'INPUT_MEAN', 'OUTPUT_SUM', 'OUTPUT_MEAN', 'CACHE_READ_SUM', 'CACHE_READ_MEAN', 'CACHE_WRITE_SUM', 'CACHE_WRITE_MEAN', 'COST', 'UNKNOWN_COST_RUNS', 'P50_MS', 'P90_MS', 'P99_MS', 'metrics'];

function expectedRow(group: Record_): string[] {
  const cell = (value: unknown): string => (value === null || value === undefined ? '-' : String(value));
  const cost = Object.entries(group.cost.sums as Record<string, number>).map(([currency, sum]) => `${currency}=${sum}`).join(',') || '-';
  return [
    cell(group.key), cell(group.runs), cell(group.failures), cell(group.failureRate),
    ...(['input', 'output', 'cacheRead', 'cacheWrite'] as const).flatMap((kind) => [cell(group.tokens[kind].sum), cell(group.tokens[kind].mean)]),
    cost, cell(group.cost.unknownRuns), cell(group.latencyMs.p50), cell(group.latencyMs.p90), cell(group.latencyMs.p99), '-',
  ];
}

const cells = (line: string): string[] => line.trim().split(/\s+/u);

// SDLC-TEST-CASE: WI-0035-10000000_TC-CLI-OUTPUT
test('WI-0035-10000000_TC-CLI-OUTPUT llm runs summary prints the json document and the table of the stored runs', async () => {
  await withRoot(async (root) => {
    const records = [
      record('run-1', '2026-06-10T10:00:00.000Z', { model: 'm1', usage: { inputTokens: 100, outputTokens: 10 }, cost: reported(0.5, 'USD'), durationMs: 40 }),
      record('run-2', '2026-06-10T11:00:00.000Z', { model: 'm1', status: 'provider_error', usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 4 }, cost: reported(0.25, 'EUR'), durationMs: 10 }),
      record('run-3', '2026-06-11T10:00:00.000Z', { model: 'm1', usage: { inputTokens: 300 }, durationMs: 30 }),
      record('run-4', '2026-06-11T11:00:00.000Z', { model: 'm2', status: 'output_invalid', usage: { inputTokens: 50, outputTokens: 5 }, cost: reported(0.125, 'USD'), durationMs: 20 }),
      record('run-5', '2026-06-12T10:00:00.000Z', { durationMs: 7 }),
    ];
    await seed(root, records);
    const before = await filesUnder(root);
    const validate = await compileSchema();
    const expected = summaryLibrary.summarizeRuns(records, 'model');
    assert.equal(expected.groups.length, 3);

    for (const args of [['runs', 'summary', '--by', 'model', '--format=json'], ['runs', 'summary', '--by', 'model', '--format', 'json'], ['runs', 'summary', '--by=model', '--format=json']]) {
      const result = await run(args);
      assert.equal(result.exitCode, 0, args.join(' '));
      assert.equal(result.stderr, '', args.join(' '));
      const document = JSON.parse(result.stdout) as Record_;
      assert.equal(validate(document), true, args.join(' '));
      assert.deepEqual(document, expected, args.join(' '));
    }

    for (const args of [['runs', 'summary', '--by', 'model'], ['runs', 'summary', '--by', 'model', '--format=table']]) {
      const result = await run(args);
      assert.equal(result.exitCode, 0, args.join(' '));
      assert.equal(result.stderr, '', args.join(' '));
      const table = lines(result.stdout);
      assert.equal(table.length, expected.groups.length + 1);
      assert.deepEqual(cells(table[0]!), TABLE_HEADER);
      for (const [index, group] of (expected.groups as Record_[]).entries()) {
        assert.deepEqual(cells(table[index + 1]!), expectedRow(group), `group ${String(group.key)}`);
      }
    }
    assert.deepEqual(await filesUnder(root), before);
  });
});

// SDLC-TEST-CASE: WI-0035-10000000_TC-CLI-FILTERS
test('WI-0035-10000000_TC-CLI-FILTERS every llm runs filter option, --limit and every --by grouping summarize the runs selectRuns selects', async () => {
  await withRoot(async (root) => {
    const now = Date.now();
    const ago = (milliseconds: number): string => new Date(now - milliseconds).toISOString();
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    const records = [
      record('run-a', ago(HOUR), { requestName: 'alpha', variant: { digest: DIGEST_1, name: 'concise' }, model: 'm1', provider: 'p1', status: 'success', tags: { team: 'core', run: '1' }, usage: { inputTokens: 10 }, durationMs: 5 }),
      record('run-b', ago(3 * DAY), { requestName: 'beta', variant: { digest: DIGEST_2 }, model: 'm1', provider: 'p2', status: 'provider_error', tags: { team: 'core' }, usage: { inputTokens: 20 }, durationMs: 15 }),
      record('run-c', ago(3 * DAY + HOUR), { model: 'm2', status: 'success', cost: reported(0.5, 'USD'), durationMs: 25 }),
      record('run-d', ago(10 * DAY), { requestName: 'alpha', model: 'm2', provider: 'p1', status: 'success', tags: { team: 'core', run: '1' }, durationMs: 35 }),
      record('run-e', ago(10 * DAY + HOUR), { requestName: 'beta', variant: { digest: DIGEST_3, name: 'terse' }, model: 'm1', provider: 'p1', status: 'provider_error', tags: { team: 'ops' }, durationMs: 45 }),
    ];
    await seed(root, records);
    const store = storeOf(root);
    const summarize = async (filter: RunFilterShape, by: string): Promise<Record_> => summaryLibrary.summarizeRuns((await summaryLibrary.selectRuns(store, filter)).runs, by);
    const total = (document: Record_): number => (document.groups as Record_[]).reduce((sum, group) => sum + (group.runs as number), 0);
    const unfiltered = await run(['runs', 'summary', '--by', 'model', '--format=json']);
    assert.equal(unfiltered.exitCode, 0, unfiltered.stderr);
    assert.equal(total(JSON.parse(unfiltered.stdout)), 5);

    const cases: readonly (readonly [readonly string[], RunFilterShape])[] = [
      [['--request', 'alpha'], { requestName: 'alpha' }],
      [['--variant', DIGEST_1], { variant: DIGEST_1 }],
      [['--variant', 'terse'], { variant: 'terse' }],
      [['--model', 'm2'], { model: 'm2' }],
      [['--provider', 'p1'], { provider: 'p1' }],
      [['--status', 'provider_error'], { status: 'provider_error' }],
      [['--tag', 'team=core', '--tag', 'run=1'], { tags: { team: 'core', run: '1' } }],
      [['--since', ago(5 * DAY)], { since: new Date(ago(5 * DAY)) }],
      [['--until', ago(5 * DAY)], { until: new Date(ago(5 * DAY)) }],
      [['--since', '24h'], { since: new Date(now - DAY) }],
      [['--limit', '1'], { limit: 1 }],
      [['--limit=2'], { limit: 2 }],
    ];
    for (const [options, filter] of cases) {
      const result = await run(['runs', 'summary', '--by', 'model', '--format=json', ...options]);
      assert.equal(result.exitCode, 0, `${options.join(' ')}: ${result.stderr}`);
      assert.equal(result.stderr, '', options.join(' '));
      const document = JSON.parse(result.stdout) as Record_;
      const expected = await summarize(filter, 'model');
      assert.ok(total(expected) < 5, options.join(' '));
      assert.ok(total(document) < 5, options.join(' '));
      assert.deepEqual(document, expected, options.join(' '));
    }
    const newest = JSON.parse((await run(['runs', 'summary', '--by', 'request', '--format=json', '--limit', '1'])).stdout) as Record_;
    assert.deepEqual(keysOf(newest), ['alpha']);

    for (const by of ['request', 'variant', 'provider', 'model', 'tag:team', 'tag:run']) {
      const result = await run(['runs', 'summary', '--by', by, '--format=json']);
      assert.equal(result.exitCode, 0, `${by}: ${result.stderr}`);
      const document = JSON.parse(result.stdout) as Record_;
      assert.equal(document.by, by);
      assert.deepEqual(document, await summarize({}, by), by);
    }
  });
});

// SDLC-TEST-CASE: WI-0035-10000000_TC-CLI-USAGE-ERRORS
test('WI-0035-10000000_TC-CLI-USAGE-ERRORS invalid llm runs summary arguments are usage errors, and llm runs still rejects other further arguments', async () => {
  await withRoot(async (root) => {
    const invalid: readonly (readonly string[])[] = [
      ['runs', 'summary'],
      ['runs', 'summary', '--by', 'bogus'],
      ['runs', 'summary', '--by', 'tag:'],
      ['runs', 'summary', '--by', 'model', '--by', 'provider'],
      ['runs', 'summary', '--by', 'model', '--format=jsonl'],
      ['runs', 'summary', '--by', 'model', '--format=full'],
      ['runs', 'summary', '--by', 'model', '--limit', '0'],
      ['runs', 'summary', '--by', 'model', '--since', 'yesterday'],
      ['runs', 'summary', '--by', 'model', '--tag', 'novalue'],
      ['runs', 'summary', '--by', 'model', '--bogus'],
      ['runs', 'summary', '--by'],
      ['runs', 'summary', '--by', 'model', 'extra'],
    ];
    for (const args of invalid) {
      const result = await run(args);
      assert.equal(result.exitCode, 2, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
      const envelope = JSON.parse(result.stderr) as Record_;
      assert.equal(envelope.status, 'input_invalid', args.join(' '));
      assert.equal(envelope.errors[0].code, 'REQUEST_INVALID', args.join(' '));
      assert.ok((envelope.errors[0].message as string).startsWith('Usage: llm runs summary'), envelope.errors[0].message);
    }
    const extra = await run(['runs', 'extra']);
    assert.equal(extra.exitCode, 2);
    assert.equal(extra.stdout, '');
    const envelope = JSON.parse(extra.stderr) as Record_;
    assert.equal(envelope.status, 'input_invalid');
    assert.equal(envelope.errors[0].code, 'REQUEST_INVALID');
    assert.ok(!(envelope.errors[0].message as string).startsWith('Usage: llm runs summary'));
    assert.equal(existsSync(root), false);
  });
});

// SDLC-TEST-CASE: WI-0035-10000000_TC-CLI-INVALID-LINES
test('WI-0035-10000000_TC-CLI-INVALID-LINES llm runs summary reports invalid store lines on stderr and exits 1 while summarizing the valid runs', async () => {
  await withRoot(async (root) => {
    const records = [
      record('run-1', '2026-06-11T09:00:00.000Z', { model: 'm1', durationMs: 10 }),
      record('run-2', '2026-06-11T10:00:00.000Z', { model: 'm2', status: 'provider_error', durationMs: 20 }),
      record('run-3', '2026-06-11T11:00:00.000Z', { model: 'm1', durationMs: 30 }),
    ];
    await seed(root, records);
    const numbers = await appendRaw(root, '2026-06-11', ['this is not json', JSON.stringify({ runId: 'run-bad', schema: RUN_RECORD_ID })]);
    const file = join(root, '2026-06-11.jsonl');
    const expected = summaryLibrary.summarizeRuns(records, 'model');

    const json = await run(['runs', 'summary', '--by', 'model', '--format=json']);
    assert.equal(json.exitCode, 1);
    assert.deepEqual(JSON.parse(json.stdout), expected);
    assert.equal(lines(json.stderr).length, 2);
    for (const number of numbers) assert.ok(json.stderr.includes(`${file}:${number}`), json.stderr);

    const table = await run(['runs', 'summary', '--by', 'model']);
    assert.equal(table.exitCode, 1);
    const printed = lines(table.stdout);
    assert.equal(printed.length, expected.groups.length + 1);
    assert.deepEqual(printed.slice(1).map((line) => cells(line)), (expected.groups as Record_[]).map(expectedRow));
    assert.equal(lines(table.stderr).length, 2);
    for (const number of numbers) assert.ok(table.stderr.includes(`${file}:${number}`), table.stderr);
  });
});

// SDLC-TEST-CASE: WI-0035-10000000_TC-CLI-EMPTY-AND-STORE
test('WI-0035-10000000_TC-CLI-EMPTY-AND-STORE zero runs give an empty summary, the store is only read, and an unresolvable store is a configuration error', async () => {
  await withRoot(async (root) => {
    const validate = await compileSchema();
    assert.equal(existsSync(root), false);
    const json = await run(['runs', 'summary', '--by', 'request', '--format=json']);
    assert.equal(json.exitCode, 0, json.stderr);
    assert.equal(json.stderr, '');
    const document = JSON.parse(json.stdout) as Record_;
    assert.equal(validate(document), true);
    assert.deepEqual(document, { schema: RUN_SUMMARY_ID, by: 'request', groups: [] });
    const table = await run(['runs', 'summary', '--by', 'request']);
    assert.equal(table.exitCode, 0, table.stderr);
    assert.equal(table.stderr, '');
    assert.equal(lines(table.stdout).length, 1);
    assert.deepEqual(cells(lines(table.stdout)[0]!), TABLE_HEADER);
    assert.equal(existsSync(root), false);

    await seed(root, [record('run-1', '2026-06-10T10:00:00.000Z', { requestName: 'alpha' }), record('run-2', '2026-06-11T10:00:00.000Z', { requestName: 'beta' })]);
    const before = await filesUnder(root);
    assert.ok(before.size > 0);
    for (const args of [['runs', 'summary', '--by', 'request', '--format=json'], ['runs', 'summary', '--by', 'request']]) {
      const result = await run(args);
      assert.equal(result.exitCode, 0, result.stderr);
    }
    assert.deepEqual(await filesUnder(root), before);

    process.env.LLM_RUN_STORE_ROOT = 'relative/runs';
    for (const args of [['runs', 'summary', '--by', 'request'], ['runs', 'summary', '--by', 'request', '--format=json']]) {
      const result = await run(args);
      assert.equal(result.exitCode, 1, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
      const envelope = JSON.parse(result.stderr) as Record_;
      assert.deepEqual([envelope.status, envelope.errors[0].code, envelope.errors[0].phase], ['configuration_error', 'CONFIGURATION_INVALID', 'configuration']);
    }
  });
});
