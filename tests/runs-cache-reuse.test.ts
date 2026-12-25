import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { RunStoreFactory } from '../src/run-store.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const CACHE_REUSE_ID = 'https://schemas.handschuh.dev/llm/cache-reuse/v1';
const CACHE_REUSE_PATH = 'schemas/cache-reuse/v1/cache-reuse.schema.json';
const RUN_EXPORT_ID = 'https://schemas.handschuh.dev/llm/run-export/v1';
const RUN_RECORD_ID = 'https://schemas.handschuh.dev/llm/run-record/v1';
const RUN_RECORD_V5_ID = 'https://schemas.handschuh.dev/llm/run-record/v5';
const SIGNAL_ID = 'https://schemas.handschuh.dev/llm/signal/v1';
const DIGEST_1 = '1'.repeat(64);
const DIGEST_2 = '2'.repeat(64);
const COLUMNS = ['REQUEST', 'VARIANT', 'RUNS', 'MEASURED_RUNS', 'INPUT_TOKENS', 'CACHE_READ_TOKENS', 'CACHE_READ_PER_INPUT_TOKEN'];

type Record_ = Record<string, any>;

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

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

/** An empty temporary directory with an isolated HOME, LLM_CONFIG and run store, all restored and removed afterwards. */
async function withRoot<T>(operation: (root: string, base: string) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), 'llm-runs-cache-reuse-'));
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

function signal(runId: string, metric: string, value: number): Record_ {
  return { schema: SIGNAL_ID, runId, metric, value, source: 'person', recordedAt: '2026-12-17T10:05:00.000Z' };
}

/** Append the records and then the signals to the jsonl store of `root`, in the given order. */
async function seed(root: string, records: readonly Record_[], signals: readonly Record_[] = []): Promise<void> {
  const store = RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
  for (const entry of records) await store.append(entry as never);
  for (const entry of signals) await store.appendSignal!(entry as never);
}

const lines = (text: string): string[] => text.split('\n').filter((entry) => entry !== '');
const parsed = (text: string): Record_[] => lines(text).map((entry) => JSON.parse(entry) as Record_);

/** Every file under `directory`, by path relative to it, with its bytes. */
async function snapshot(directory: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  async function walk(current: string): Promise<void> {
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.set(relative(directory, path), await readFile(path, 'utf8'));
    }
  }
  await walk(directory);
  return files;
}

function envelope(captured: Captured): { status: string; errors: { code: string; phase: string; message: string }[] } {
  const value = JSON.parse(captured.stderr) as { status: string; errors: { code: string; phase: string; message: string }[] };
  assert.equal(value.errors.length, 1);
  return value;
}

async function cacheReuseSchema(): Promise<Record_> {
  return JSON.parse(await readFile(join(repositoryRoot, CACHE_REUSE_PATH), 'utf8')) as Record_;
}

async function compiledSchema() {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv.compile(await cacheReuseSchema());
}

/** The groups of `llm runs cache-reuse --format=json`, which must succeed, print nothing on stderr and print a valid document. */
async function groupsOf(options: readonly string[] = []): Promise<Record_[]> {
  const result = await run(['runs', 'cache-reuse', '--format=json', ...options]);
  assert.deepEqual([result.exitCode, result.stderr], [0, ''], options.join(' '));
  const document = JSON.parse(result.stdout) as Record_;
  const validate = await compiledSchema();
  assert.equal(validate(document), true, JSON.stringify(validate.errors));
  assert.deepEqual(Object.keys(document).sort(), ['groups', 'schema']);
  assert.equal(document.schema, CACHE_REUSE_ID);
  return document.groups as Record_[];
}

function group(request: string | null, variant: string | null, runs: number, measuredRuns: number, inputTokens: number, cacheReadTokens: number, cacheReadPerInputToken: number | null): Record_ {
  return { request, variant, runs, measuredRuns, inputTokens, cacheReadTokens, cacheReadPerInputToken };
}

/** Ascending code-unit order with null last. */
function keyOrder(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return left < right ? -1 : 1;
}

/** The groups WI-0075_REQ_001 gives for the records, computed independently of the implementation. */
function expectedGroups(records: readonly Record_[]): Record_[] {
  const groups: Record_[] = [];
  for (const entry of records) {
    const request: string | null = entry.requestName ?? null;
    const variant: string | null = entry.variant?.digest ?? null;
    let found = groups.find((each) => each.request === request && each.variant === variant);
    if (found === undefined) {
      found = group(request, variant, 0, 0, 0, 0, null);
      groups.push(found);
    }
    found.runs += 1;
    if (entry.usage.inputTokens === undefined || entry.usage.cacheReadTokens === undefined || entry.aggregatesChildRuns === true) continue;
    found.measuredRuns += 1;
    found.inputTokens += entry.usage.inputTokens;
    found.cacheReadTokens += entry.usage.cacheReadTokens;
  }
  for (const each of groups) each.cacheReadPerInputToken = each.inputTokens === 0 ? null : each.cacheReadTokens / each.inputTokens;
  return groups.sort((left, right) => keyOrder(left.request, right.request) || keyOrder(left.variant, right.variant));
}

/**
 * The seven runs of WI-0075_REQ_001_AC_001. The newest run belongs to the group listed last and the oldest to the group
 * listed first, so a report that keeps the order in which it reads the runs has the wrong order.
 */
function criterionRecords(): Record_[] {
  const a1 = { requestName: 'a', variant: { digest: DIGEST_1 } };
  return [
    record('run-1', '2026-06-01T10:00:00.000Z', { ...a1, usage: { inputTokens: 1000, cacheReadTokens: 500 } }),
    record('run-2', '2026-06-02T10:00:00.000Z', { ...a1, usage: { inputTokens: 2000, cacheReadTokens: 1000 } }),
    record('run-3', '2026-06-03T10:00:00.000Z', { ...a1, usage: { inputTokens: 700 } }),
    record('run-4', '2026-06-04T10:00:00.000Z', { requestName: 'a', variant: { digest: DIGEST_2 }, usage: { inputTokens: 400, cacheReadTokens: 1200 } }),
    record('run-5', '2026-06-05T10:00:00.000Z', { requestName: 'b', variant: { digest: DIGEST_1 }, usage: { inputTokens: 0, cacheReadTokens: 0 } }),
    record('run-6', '2026-06-06T10:00:00.000Z', { schema: RUN_RECORD_V5_ID, aggregatesChildRuns: true, usage: { inputTokens: 900, cacheReadTokens: 900 } }),
    record('run-7', '2026-06-07T10:00:00.000Z', { usage: { cacheReadTokens: 50 } }),
  ];
}

const CRITERION_GROUPS = [
  group('a', DIGEST_1, 3, 2, 3000, 1500, 0.5),
  group('a', DIGEST_2, 1, 1, 400, 1200, 3),
  group('b', DIGEST_1, 1, 1, 0, 0, null),
  group(null, null, 2, 0, 0, 0, null),
];

/**
 * Runs that differ in request, variant, model, provider, status, tags and start time, each with its own token counts, so
 * that leaving out any one of them changes the report. The two newest belong to the groups listed last.
 */
function filterRecords(): Record_[] {
  const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  return [
    record('run-a', '2026-06-10T10:00:00.000Z', { requestName: 'alpha', variant: { digest: DIGEST_1, name: 'concise' }, model: 'm1', provider: 'p1', tags: { team: 'core' }, usage: { inputTokens: 100, cacheReadTokens: 10 } }),
    record('run-b', '2026-06-11T10:00:00.000Z', { requestName: 'alpha', variant: { digest: DIGEST_2 }, model: 'm2', provider: 'p2', status: 'provider_error', tags: { team: 'ops' }, usage: { inputTokens: 200, cacheReadTokens: 30 } }),
    record('run-c', '2026-06-12T10:00:00.000Z', { model: 'm1', provider: 'p1', usage: { inputTokens: 300, cacheReadTokens: 70 } }),
    record('run-d', '2026-06-13T10:00:00.000Z', { requestName: 'beta', variant: { digest: DIGEST_1, name: 'concise' }, model: 'm2', provider: 'p1', tags: { team: 'core' }, usage: { inputTokens: 400, cacheReadTokens: 110 } }),
    record('run-e', '2026-06-14T10:00:00.000Z', { requestName: 'beta', variant: { digest: DIGEST_2 }, model: 'm1', provider: 'p2', tags: { team: 'ops' }, usage: { inputTokens: 500, cacheReadTokens: 130 } }),
    record('run-recent', recent, { requestName: 'gamma', model: 'm1', provider: 'p1', tags: { team: 'core' }, usage: { inputTokens: 600, cacheReadTokens: 170 } }),
  ];
}

const FILTER_OPTION_SETS: readonly (readonly string[])[] = [
  ['--request', 'alpha'],
  ['--variant', DIGEST_1],
  ['--variant=concise'],
  ['--model', 'm1'],
  ['--provider=p1'],
  ['--status', 'provider_error'],
  ['--tag', 'team=core'],
  ['--since', '2026-06-12T10:00:00.000Z'],
  ['--until', '2026-06-12T10:00:00.000Z'],
  ['--limit', '2'],
];

// SDLC-TEST-CASE: WI-0075-10000000_TC-GROUPS
test('WI-0075-10000000_TC-GROUPS llm runs cache-reuse reports the runs, measured runs, input tokens, cache reads and their quotient of each request and variant, in code-unit order with null last', async () => {
  await withRoot(async (root) => {
    await seed(root, criterionRecords());
    assert.deepEqual(await groupsOf(), CRITERION_GROUPS);
  });
  await withRoot(async (root) => {
    const usage = { inputTokens: 10, cacheReadTokens: 5 };
    const variant = (digest: string) => ({ variant: { digest } });
    await seed(root, [
      record('run-1', '2026-06-01T10:00:00.000Z', { requestName: 'a', usage }),
      record('run-2', '2026-06-02T10:00:00.000Z', { requestName: 'a', ...variant(DIGEST_2), usage }),
      record('run-3', '2026-06-03T10:00:00.000Z', { ...variant(DIGEST_1), usage }),
      record('run-4', '2026-06-04T10:00:00.000Z', { requestName: 'a', ...variant(DIGEST_1), usage }),
      record('run-5', '2026-06-05T10:00:00.000Z', { requestName: 'B', ...variant(DIGEST_1), usage }),
      record('run-6', '2026-06-06T10:00:00.000Z', { usage }),
    ]);
    assert.deepEqual((await groupsOf()).map((entry) => [entry.request, entry.variant]), [
      ['B', DIGEST_1], ['a', DIGEST_1], ['a', DIGEST_2], ['a', null], [null, DIGEST_1], [null, null],
    ]);
  });
});

// SDLC-TEST-CASE: WI-0075-10000000_TC-FORMATS
test('WI-0075-10000000_TC-FORMATS cache-reuse/v1 is closed, the JSON documents validate and the table lists the same groups', async () => {
  const schema = await cacheReuseSchema();
  const validate = await compiledSchema();
  assert.equal(schema.$id, CACHE_REUSE_ID);
  assert.ok(schema.examples.length > 0 && schema['x-negativeExamples'].length > 0);
  for (const [index, example] of schema.examples.entries()) assert.equal(validate(example), true, `example ${index + 1}: ${JSON.stringify(validate.errors)}`);
  for (const negative of schema['x-negativeExamples']) assert.equal(validate(negative.data), false, `negative example ${negative.name}`);
  const document = { schema: CACHE_REUSE_ID, groups: CRITERION_GROUPS };
  assert.equal(validate(document), true, JSON.stringify(validate.errors));
  assert.equal(validate({ ...document, extra: true }), false, 'another member at the root');
  assert.equal(validate({ ...document, groups: [{ ...CRITERION_GROUPS[0], extra: true }] }), false, 'another member in a group');

  await withRoot(async (root) => {
    await seed(root, criterionRecords());
    const groups = await groupsOf();
    for (const options of [[], ['--format=table'], ['--format', 'table']]) {
      const table = await run(['runs', 'cache-reuse', ...options]);
      assert.deepEqual([table.exitCode, table.stderr], [0, ''], options.join(' '));
      const rows = lines(table.stdout).map((line) => line.trim().split(/\s+/u));
      assert.deepEqual(rows[0], COLUMNS);
      assert.deepEqual(rows.slice(1), groups.map((entry) => [entry.request, entry.variant, entry.runs, entry.measuredRuns, entry.inputTokens, entry.cacheReadTokens, entry.cacheReadPerInputToken].map((value) => (value === null ? '-' : JSON.stringify(value).replace(/^"|"$/gu, '')))));
    }
  });
  await withRoot(async () => {
    assert.deepEqual(await groupsOf(), []);
    const json = await run(['runs', 'cache-reuse', '--format', 'json']);
    assert.deepEqual(JSON.parse(json.stdout), { schema: CACHE_REUSE_ID, groups: [] });
    const table = await run(['runs', 'cache-reuse']);
    assert.deepEqual([table.exitCode, table.stderr], [0, '']);
    assert.deepEqual(lines(table.stdout).map((line) => line.trim().split(/\s+/u)), [COLUMNS]);
  });
});

// SDLC-TEST-CASE: WI-0075-10000000_TC-FILTERS
test('WI-0075-10000000_TC-FILTERS with every filter option the report covers exactly the runs llm runs lists', async () => {
  await withRoot(async (root) => {
    const records = filterRecords();
    await seed(root, records);
    const unfiltered = await groupsOf();
    assert.deepEqual(unfiltered, expectedGroups(records));
    for (const options of FILTER_OPTION_SETS) {
      const label = options.join(' ');
      const listing = await run(['runs', '--format=jsonl', ...options]);
      assert.deepEqual([listing.exitCode, listing.stderr], [0, ''], label);
      const listed = parsed(listing.stdout);
      assert.ok(listed.length > 0 && listed.length < records.length, `${label} leaves out a run`);
      const groups = await groupsOf(options);
      assert.deepEqual(groups, expectedGroups(listed), label);
      assert.notDeepEqual(groups, unfiltered, label);
    }
    // The limit counts runs: the two newest are in the two groups that are listed last.
    assert.deepEqual((await groupsOf(['--limit', '2'])).map((entry) => entry.request), ['beta', 'gamma']);
  });
});

// SDLC-TEST-CASE: WI-0075-10000000_TC-READ-ONLY-AND-ERRORS
test('WI-0075-10000000_TC-READ-ONLY-AND-ERRORS llm runs cache-reuse only reads, reports store problems as llm runs summary does and refuses usage errors', async () => {
  await withRoot(async (root, base) => {
    await seed(root, criterionRecords(), [signal('run-1', 'review.accepted', 1)]);
    const before = await snapshot(root);
    assert.ok(before.size > 1);
    for (const args of [['runs', 'cache-reuse'], ['runs', 'cache-reuse', '--format=json', '--request', 'a', '--since', '2026-01-01', '--limit', '3']]) {
      const result = await run(args);
      assert.deepEqual([result.exitCode, result.stderr], [0, ''], args.join(' '));
      assert.deepEqual(await snapshot(root), before, args.join(' '));
    }
    assert.deepEqual(await readdir(base), ['runs']);

    await appendFile(join(root, '2026-06-02.jsonl'), 'this is not json\n');
    const summary = await run(['runs', 'summary', '--by', 'request']);
    assert.equal(summary.exitCode, 1);
    const partial = await run(['runs', 'cache-reuse', '--format=json']);
    assert.equal(partial.exitCode, 1);
    assert.ok(partial.stderr.includes(`${join(root, '2026-06-02.jsonl')}:2`), partial.stderr);
    assert.equal(partial.stderr, summary.stderr);
    assert.deepEqual(JSON.parse(partial.stdout), { schema: CACHE_REUSE_ID, groups: CRITERION_GROUPS });

    process.env.LLM_RUN_STORE = 'no-such-store';
    const unresolved = await run(['runs', 'cache-reuse']);
    assert.deepEqual([unresolved.exitCode, unresolved.stdout], [1, '']);
    assert.deepEqual([envelope(unresolved).status, envelope(unresolved).errors[0]!.code], ['configuration_error', 'CONFIGURATION_INVALID']);
  });
  await withRoot(async (root, base) => {
    const result = await run(['runs', 'cache-reuse']);
    assert.deepEqual([result.exitCode, result.stderr], [0, '']);
    assert.equal(existsSync(root), false);
    assert.deepEqual(await readdir(base), []);
  });
  await withRoot(async (root, base) => {
    await seed(root, criterionRecords());
    const output = join(base, 'out.jsonl');
    const invalid: readonly (readonly string[])[] = [
      ['--by', 'request'],
      ['--metric', 'review.accepted'],
      ['--output', output],
      ['--parent', 'run-1'],
      ['--bogus'],
      ['--debug'],
      ['--request'],
      ['--since'],
      ['--format'],
      ['--limit'],
      ['--request', 'a', '--request', 'b'],
      ['--limit', '1', '--limit', '2'],
      ['--format=json', '--format=table'],
      ['--tag', 'team=core', '--tag', 'team=ops'],
      ['--tag', 'novalue'],
      ['--format=jsonl'],
      ['--format', 'full'],
      ['--limit', '0'],
      ['--limit', 'two'],
      ['--since', 'yesterday'],
      ['--since', '2026-06-02', '--until', '2026-06-01'],
      ['extra'],
    ];
    for (const args of [...invalid.map((options) => ['runs', 'cache-reuse', ...options]), ['runs', 'extra']]) {
      const label = args.join(' ');
      const result = await run(args);
      assert.deepEqual([result.exitCode, result.stdout], [2, ''], label);
      assert.deepEqual([envelope(result).status, envelope(result).errors[0]!.code], ['input_invalid', 'REQUEST_INVALID'], label);
    }
    assert.deepEqual(await readdir(base), ['runs']);
  });
});

// SDLC-TEST-CASE: WI-0075-10000000_TC-EXPORT-REPRODUCES
test('WI-0075-10000000_TC-EXPORT-REPRODUCES llm runs cache-reuse --export prints the bytes the store it was written from gives, without reading a store', async () => {
  await withRoot(async (root, base) => {
    await seed(root, filterRecords(), [signal('run-a', 'review.accepted', 1), signal('run-a', 'review.score', 4), signal('run-e', 'review.accepted', 0)]);
    const all = join(base, 'all.jsonl');
    const alpha = join(base, 'alpha.jsonl');
    const empty = join(base, 'empty.jsonl');
    assert.equal((await run(['runs', 'export', '--output', all])).exitCode, 0);
    assert.equal((await run(['runs', 'export', '--request', 'alpha', '--output', alpha])).exitCode, 0);
    assert.ok(parsed(await readFile(all, 'utf8')).some((entry) => entry.kind === 'signal'));
    await writeFile(empty, '');

    const formats = [['--format=table'], ['--format=json']];
    const fromStore = new Map<string, string>();
    const unfiltered = new Map<string, string>();
    const noRuns = new Map<string, string>();
    for (const format of formats) {
      for (const options of [[], ...FILTER_OPTION_SETS]) {
        const args = ['runs', 'cache-reuse', ...format, ...options];
        const result = await run(args);
        assert.deepEqual([result.exitCode, result.stderr], [0, ''], args.join(' '));
        fromStore.set(args.join(' '), result.stdout);
        if (options.length === 0) unfiltered.set(format[0]!, result.stdout);
        else assert.notEqual(result.stdout, unfiltered.get(format[0]!), `${args.join(' ')} leaves out a run`);
      }
      noRuns.set(format[0]!, (await run(['runs', 'cache-reuse', ...format, '--request', 'nobody'])).stdout);
    }

    const before = await snapshot(root);
    const absent = join(base, 'absent');
    for (const [type, storeRoot] of [['jsonl', root], ['no-such-store', root], ['jsonl', absent]] as const) {
      process.env.LLM_RUN_STORE = type;
      process.env.LLM_RUN_STORE_ROOT = storeRoot;
      for (const format of formats) {
        for (const options of [[], ...FILTER_OPTION_SETS]) {
          const label = ['runs', 'cache-reuse', ...format, ...options].join(' ');
          const result = await run(['runs', 'cache-reuse', ...format, '--export', all, ...options]);
          assert.deepEqual([result.exitCode, result.stderr], [0, ''], `${type} ${label}`);
          assert.equal(result.stdout, fromStore.get(label), `${type} ${label}`);
          assert.notEqual(result.stdout, noRuns.get(format[0]!), `${type} ${label}`);
        }
        const requested = await run(['runs', 'cache-reuse', ...format, `--export=${alpha}`]);
        assert.deepEqual([requested.exitCode, requested.stderr], [0, '']);
        assert.equal(requested.stdout, fromStore.get(['runs', 'cache-reuse', ...format, '--request', 'alpha'].join(' ')));
        const nothing = await run(['runs', 'cache-reuse', ...format, '--export', empty]);
        assert.deepEqual([nothing.exitCode, nothing.stderr], [0, '']);
        assert.equal(nothing.stdout, noRuns.get(format[0]!));
      }
    }
    assert.deepEqual(await snapshot(root), before);
    assert.equal(existsSync(absent), false);
  });
});

// SDLC-TEST-CASE: WI-0075-10000000_TC-EXPORT-FAILURES
test('WI-0075-10000000_TC-EXPORT-FAILURES an unreadable export file, lines that are no run-export/v1 envelopes and a malformed --export are reported', async () => {
  await withRoot(async (root, base) => {
    const records = criterionRecords();
    await seed(root, records, [signal('run-1', 'review.accepted', 1)]);
    const directory = join(base, 'a-directory');
    await mkdir(directory);
    for (const file of [join(base, 'missing.jsonl'), directory]) {
      const result = await run(['runs', 'cache-reuse', '--export', file]);
      assert.deepEqual([result.exitCode, result.stdout], [1, ''], file);
      const failure = envelope(result);
      assert.deepEqual([failure.status, failure.errors[0]!.code], ['configuration_error', 'SOURCE_RESOLUTION_FAILED'], file);
      assert.ok(failure.errors[0]!.message.includes(file), failure.errors[0]!.message);
    }

    const exportFile = join(base, 'export.jsonl');
    assert.equal((await run(['runs', 'export', '--output', exportFile])).exitCode, 0);
    const valid = lines(await readFile(exportFile, 'utf8'));
    const run_ = record('run-bad', '2026-06-09T10:00:00.000Z', { requestName: 'a', usage: { inputTokens: 5, cacheReadTokens: 5 } });
    const signal_ = signal('run-bad', 'review.accepted', 1);
    const { usage: _usage, ...withoutUsage } = run_;

    /** Put the bad lines between the valid ones, run the command and return the line numbers stderr names. */
    async function reported(badLines: readonly string[]): Promise<{ readonly result: Captured; readonly expected: number[]; readonly named: number[] }> {
      const file = join(base, 'mixed.jsonl');
      const mixed = [...valid];
      const expected: number[] = [];
      badLines.forEach((line, index) => {
        const at = 1 + index * 2;
        mixed.splice(at, 0, line);
        expected.push(at + 1);
      });
      await writeFile(file, `${mixed.join('\n')}\n`);
      const result = await run(['runs', 'cache-reuse', '--format=json', '--export', file]);
      const named = lines(result.stderr).map((entry) => {
        const at = entry.indexOf(`${file}:`);
        assert.ok(at >= 0, entry);
        return Number.parseInt(entry.slice(at + file.length + 1), 10);
      });
      return { result, expected, named };
    }

    const four = await reported([
      'this is not json',
      JSON.stringify({ schema: 'https://schemas.handschuh.dev/llm/run-export/v2', kind: 'run', run: run_ }),
      JSON.stringify({ schema: RUN_EXPORT_ID, kind: 'trace', run: run_ }),
      JSON.stringify({ schema: RUN_EXPORT_ID, kind: 'run', run: withoutUsage }),
    ]);
    assert.equal(four.result.exitCode, 1);
    assert.deepEqual(four.named, four.expected);
    assert.deepEqual(JSON.parse(four.result.stdout), { schema: CACHE_REUSE_ID, groups: CRITERION_GROUPS });

    const others = await reported([
      '',
      'null',
      '[]',
      JSON.stringify(run_),
      JSON.stringify({ schema: RUN_EXPORT_ID, kind: 'run' }),
      JSON.stringify({ schema: RUN_EXPORT_ID, kind: 'run', run: run_, extra: true }),
      JSON.stringify({ schema: RUN_EXPORT_ID, kind: 'run', run: run_, signal: signal_ }),
      JSON.stringify({ schema: RUN_EXPORT_ID, kind: 'signal', signal: { ...signal_, value: '1' } }),
    ]);
    assert.equal(others.result.exitCode, 1);
    assert.deepEqual(others.named, others.expected);
    assert.deepEqual(JSON.parse(others.result.stdout), { schema: CACHE_REUSE_ID, groups: CRITERION_GROUPS });

    for (const args of [['--export'], ['--export='], ['--export', exportFile, '--export', exportFile]]) {
      const result = await run(['runs', 'cache-reuse', ...args]);
      assert.deepEqual([result.exitCode, result.stdout], [2, ''], args.join(' '));
      assert.deepEqual([envelope(result).status, envelope(result).errors[0]!.code], ['input_invalid', 'REQUEST_INVALID'], args.join(' '));
    }
  });
});

/** The text of the first section whose heading contains `name`, up to the next heading of its level or above; code fences hold no heading. */
function section(markdown: string, name: string): string | undefined {
  let level = 0;
  let fenced = false;
  const found: string[] = [];
  for (const line of markdown.split('\n')) {
    if (line.startsWith('```')) fenced = !fenced;
    const heading = fenced ? null : /^(#+) (.*)$/u.exec(line);
    if (level === 0) {
      if (heading !== null && heading[2]!.includes(name)) {
        level = heading[1]!.length;
        found.push(line);
      }
      continue;
    }
    if (heading !== null && heading[1]!.length <= level) break;
    found.push(line);
  }
  return level === 0 ? undefined : found.join('\n');
}

const collapsed = (text: string): string => text.replace(/\s+/gu, ' ');

// SDLC-TEST-CASE: WI-0075-10000000_TC-HELP-AND-DOCUMENTATION
test('WI-0075-10000000_TC-HELP-AND-DOCUMENTATION the help lists llm runs cache-reuse and the run reference and SKILL.md describe it', async () => {
  await withRoot(async () => {
    const general = await run(['-h']);
    assert.deepEqual([general.exitCode, general.stderr], [0, '']);
    assert.ok(lines(general.stdout).some((entry) => entry.trimStart().startsWith('llm runs cache-reuse')));
    for (const flag of ['-h', '--help']) {
      const result = await run(['runs', flag]);
      assert.deepEqual([result.exitCode, result.stderr], [0, ''], flag);
      assert.ok(result.stdout.includes('llm runs cache-reuse'), flag);
      assert.ok(result.stdout.includes('--export'), flag);
    }
  });

  const signalsReference = join(repositoryRoot, 'docs/quality-signals.md');
  const reference = await readFile(existsSync(signalsReference) ? signalsReference : join(repositoryRoot, 'README.md'), 'utf8');
  const described = section(reference, 'llm runs cache-reuse');
  assert.ok(described !== undefined, 'a heading names llm runs cache-reuse');
  const text = collapsed(described);
  for (const name of [
    '--export', 'measuredRuns', 'cacheReadPerInputToken', 'aggregatesChildRuns', CACHE_REUSE_PATH,
    'llm does not convert the counts between providers.',
    'The report of an export equals the report of the store it was written from.',
  ]) {
    assert.ok(text.includes(name), `the section names ${name}`);
  }
  const skill = collapsed(await readFile(join(repositoryRoot, 'SKILL.md'), 'utf8'));
  for (const name of ['llm runs cache-reuse', '--export']) assert.ok(skill.includes(name), `SKILL.md names ${name}`);
});
