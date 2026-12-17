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
// Looked up at call time, so the file also loads against a source that has none of the quality members yet.
import * as library from '../src/index.js';
import { RunStoreFactory, type RunStore } from '../src/run-store.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RUN_RECORD_ID = 'https://schemas.handschuh.dev/llm/run-record/v1';
const SIGNAL_ID = 'https://schemas.handschuh.dev/llm/signal/v1';
const RUN_SUMMARY_V2_ID = 'https://schemas.handschuh.dev/llm/run-summary/v2';
const RUN_SUMMARY_V1_ID = 'https://schemas.handschuh.dev/llm/run-summary/v1';

type Anything = Record<string, any>;

interface Selection {
  readonly runs: readonly Anything[];
  readonly invalid: readonly Anything[];
}

const qualityLibrary = library as unknown as {
  selectRuns: (store: RunStore, filter?: Anything) => Promise<Selection>;
  summarizeRuns: (records: readonly Anything[], by: string, signals?: readonly Anything[]) => Anything;
  RUN_SUMMARY_SCHEMA: string;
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

/**
 * FIX-RUN-STORE: an empty temporary directory, isolated from the user's HOME and configuration, whose `runs` directory
 * (not yet created) is the jsonl store root. The environment is restored and the directory removed, also on failure.
 */
async function withRoot<T>(operation: (root: string, base: string) => Promise<T>, store = 'jsonl'): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), 'llm-run-quality-'));
  const previous = { HOME: process.env.HOME, LLM_CONFIG: process.env.LLM_CONFIG, LLM_RUN_STORE: process.env.LLM_RUN_STORE, LLM_RUN_STORE_ROOT: process.env.LLM_RUN_STORE_ROOT };
  try {
    process.env.HOME = base;
    delete process.env.LLM_CONFIG;
    process.env.LLM_RUN_STORE = store;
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

function record(runId: string, startedAt: string, overrides: Anything = {}): Anything {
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

function signal(runId: string, metric: string, value: number, recordedAt = '2026-06-20T10:00:00.000Z'): Anything {
  return { schema: SIGNAL_ID, runId, metric, value, source: 'consumer', recordedAt };
}

function storeOf(root: string): RunStore {
  return RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
}

async function seed(root: string, records: readonly Anything[], signals: readonly Anything[] = []): Promise<void> {
  const store = storeOf(root);
  for (const entry of records) await store.append(entry as never);
  for (const entry of signals) await store.appendSignal!(entry as never);
}

/** The four runs A to D of WI-0037_REQ_002_AC_001, A the oldest; only B has the model `mb`. */
function metricFixture(): { readonly records: Anything[]; readonly signals: Anything[] } {
  return {
    records: [
      record('run-a', '2026-06-10T10:00:00.000Z', { model: 'ma' }),
      record('run-b', '2026-06-11T10:00:00.000Z', { model: 'mb' }),
      record('run-c', '2026-06-12T10:00:00.000Z', { model: 'ma' }),
      record('run-d', '2026-06-13T10:00:00.000Z', { model: 'ma' }),
    ],
    signals: [
      signal('run-a', 'review.score', 0.25),
      signal('run-a', 'review.score', 1),
      signal('run-b', 'review.score', 0.5),
      signal('run-c', 'accepted', 1),
    ],
  };
}

const ids = (runs: readonly Anything[]): string[] => runs.map((entry) => entry.runId);
const lines = (text: string): string[] => text.split('\n').filter((line) => line !== '');
const cells = (line: string): string[] => line.trim().split(/\s+/u);

/** Every file under `root` (signal directory included) with its bytes, keyed by its path relative to the root. */
async function snapshot(root: string, directory = root): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const [name, bytes] of await snapshot(root, path)) files.set(name, bytes);
    } else {
      files.set(path.slice(root.length + 1), await readFile(path, 'utf8'));
    }
  }
  return files;
}

function envelope(captured: Captured): { status: string; errors: { code: string; phase: string; message: string }[] } {
  const parsed = JSON.parse(captured.stderr) as { status: string; errors: { code: string; phase: string; message: string }[] };
  assert.equal(parsed.errors.length, 1);
  return parsed;
}

/** FIX-SCHEMAS: a schema of the repository compiled with Ajv 2020 and ajv-formats. */
async function compile(path: string): Promise<{ readonly schema: Anything; readonly validate: (value: unknown) => boolean }> {
  const schema = JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Anything;
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  return { schema, validate: ajv.compile(schema) as (value: unknown) => boolean };
}

// SDLC-TEST-CASE: WI-0037-10000000_TC-SHOW-SIGNALS
test('WI-0037-10000000_TC-SHOW-SIGNALS llm runs show prints the record and then the run\'s signals, one JSON line each, in recorded order', async () => {
  await withRoot(async (root) => {
    const records = [
      record('run-1', '2026-06-10T10:00:00.000Z'),
      record('run-2', '2026-06-11T10:00:00.000Z'),
      record('run-3', '2026-06-12T10:00:00.000Z'),
    ];
    const first = [signal('run-1', 'accepted', 1, '2026-06-20T10:00:00.000Z'), signal('run-1', 'review.score', 0.5, '2026-06-20T09:00:00.000Z'), signal('run-1', 'accepted', 0, '2026-06-20T11:00:00.000Z')];
    const other = signal('run-2', 'review.score', 0.25);
    await seed(root, records, [first[0]!, other, first[1]!, first[2]!]);
    const { validate } = await compile('schemas/signal/v1/signal.schema.json');

    const shown = await run(['runs', 'show', 'run-1']);
    assert.equal(shown.exitCode, 0);
    assert.equal(shown.stderr, '');
    const out = lines(shown.stdout);
    assert.equal(out.length, 4);
    assert.deepEqual(JSON.parse(out[0]!), records[0]);
    const printed = out.slice(1).map((line) => JSON.parse(line) as Anything);
    for (const line of printed) assert.equal(validate(line), true, JSON.stringify(line));
    assert.deepEqual(printed, first);
    assert.ok(!out.some((line) => line.includes('run-2')), 'no line holds the signal of another run');

    const third = await run(['runs', 'show', 'run-3']);
    assert.equal(third.exitCode, 0);
    assert.equal(third.stderr, '');
    assert.equal(lines(third.stdout).length, 1);
    assert.equal(third.stdout, `${JSON.stringify(records[2])}\n`);
  });
});

// SDLC-TEST-CASE: WI-0037-10000000_TC-SELECT-METRIC
test('WI-0037-10000000_TC-SELECT-METRIC selectRuns keeps the runs with a signal of the metric that satisfies the comparison, before limit', async () => {
  await withRoot(async (root) => {
    const { records, signals } = metricFixture();
    await seed(root, records, signals);
    const store = storeOf(root);
    const select = async (filter: Anything): Promise<string[]> => ids((await qualityLibrary.selectRuns(store, filter)).runs);

    assert.deepEqual(await select({ metric: { name: 'review.score' } }), ['run-b', 'run-a']);
    assert.deepEqual(await select({ metric: { name: 'review.score', op: '>=', value: 0.5 } }), ['run-b', 'run-a']);
    assert.deepEqual(await select({ metric: { name: 'review.score', op: '>', value: 0.5 } }), ['run-a']);
    assert.deepEqual(await select({ metric: { name: 'review.score', op: '<', value: 0.5 } }), ['run-a']);
    assert.deepEqual(await select({ metric: { name: 'review.score', op: '<=', value: 0.25 } }), ['run-a']);
    assert.deepEqual(await select({ metric: { name: 'review.score', op: '=', value: 0.5 } }), ['run-b']);
    assert.deepEqual(await select({ metric: { name: 'review.score', op: '!=', value: 1 } }), ['run-b', 'run-a']);
    assert.deepEqual(await select({ metric: { name: 'accepted', op: '=', value: 0 } }), []);
    assert.deepEqual(await select({ metric: { name: 'accepted' } }), ['run-c']);
    assert.deepEqual(await select({ metric: { name: 'unknown' } }), []);
    assert.deepEqual(await select({ metric: { name: 'review.score' }, model: 'mb' }), ['run-b']);
    assert.deepEqual(await select({ metric: { name: 'review.score' }, limit: 1 }), ['run-b']);
    // The limit counts the runs the metric leaves: run-d is the newest run, but it has no signal.
    assert.deepEqual(await select({ limit: 1 }), ['run-d']);
    // Without a metric the filter selects what it selected before.
    assert.deepEqual(await select({}), ['run-d', 'run-c', 'run-b', 'run-a']);
  });
});

/** The table of `llm runs`: the run IDs of its lines after the header. */
const tableIds = (stdout: string): string[] => lines(stdout).slice(1).map((line) => cells(line)[0]!);

// SDLC-TEST-CASE: WI-0037-10000000_TC-LIST-METRIC
test('WI-0037-10000000_TC-LIST-METRIC llm runs --metric lists the runs selectRuns selects with that metric', async () => {
  await withRoot(async (root) => {
    const { records, signals } = metricFixture();
    await seed(root, records, signals);
    const before = await snapshot(root);
    const store = storeOf(root);
    const cases: readonly (readonly [readonly string[], Anything])[] = [
      [['--metric', 'review.score'], { metric: { name: 'review.score' } }],
      [['--metric', 'review.score>=0.5'], { metric: { name: 'review.score', op: '>=', value: 0.5 } }],
      [['--metric=review.score<0.5'], { metric: { name: 'review.score', op: '<', value: 0.5 } }],
      [['--metric', 'review.score!=1'], { metric: { name: 'review.score', op: '!=', value: 1 } }],
      [['--metric', 'review.score=0.5'], { metric: { name: 'review.score', op: '=', value: 0.5 } }],
      [['--metric', 'review.score>-1'], { metric: { name: 'review.score', op: '>', value: -1 } }],
      [['--metric', 'review.score', '--model', 'mb'], { metric: { name: 'review.score' }, model: 'mb' }],
      [['--metric', 'review.score', '--limit', '1'], { metric: { name: 'review.score' }, limit: 1 }],
    ];
    for (const [args, filter] of cases) {
      const expected = (await qualityLibrary.selectRuns(store, filter)).runs;
      assert.ok(expected.length > 0, args.join(' '));
      const jsonl = await run(['runs', ...args, '--format=jsonl']);
      assert.equal(jsonl.exitCode, 0, args.join(' '));
      assert.equal(jsonl.stderr, '', args.join(' '));
      assert.deepEqual(lines(jsonl.stdout).map((line) => JSON.parse(line)), expected, args.join(' '));
      const table = await run(['runs', ...args]);
      assert.equal(table.exitCode, 0, args.join(' '));
      assert.equal(table.stderr, '', args.join(' '));
      assert.deepEqual(tableIds(table.stdout), ids(expected), args.join(' '));
    }
    assert.deepEqual(tableIds((await run(['runs', '--metric', 'review.score', '--model', 'mb'])).stdout), ['run-b']);
    assert.deepEqual(tableIds((await run(['runs', '--metric', 'accepted>0'])).stdout), ['run-c']);
    assert.deepEqual(tableIds((await run(['runs', '--metric', 'accepted=0'])).stdout), []);
    assert.deepEqual(await snapshot(root), before);
  });
});

// SDLC-TEST-CASE: WI-0037-10000000_TC-METRIC-USAGE-ERRORS
test('WI-0037-10000000_TC-METRIC-USAGE-ERRORS malformed or repeated --metric values, and --metric on llm runs summary, are usage errors', async () => {
  await withRoot(async (root) => {
    const invalid: readonly (readonly string[])[] = [
      ['runs', '--metric'],
      ['runs', '--metric', ''],
      ['runs', '--metric', 'a..b'],
      ['runs', '--metric', 'score>'],
      ['runs', '--metric', 'score>=abc'],
      ['runs', '--metric', 'score=>1'],
      ['runs', '--metric', 'score~1'],
      ['runs', '--metric', 'a', '--metric', 'b'],
      ['runs', '--metric=', '--format=jsonl'],
      ['runs', '--metric', '>1'],
      ['runs', '--metric', 'score>=1e'],
      ['runs', '--metric', 'score>=+1'],
      ['runs', 'summary', '--by', 'model', '--metric', 'accepted'],
    ];
    for (const args of invalid) {
      const result = await run(args);
      assert.equal(result.exitCode, 2, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
      const parsed = envelope(result);
      assert.deepEqual([parsed.status, parsed.errors[0]!.code], ['input_invalid', 'REQUEST_INVALID'], args.join(' '));
    }
    assert.equal(existsSync(root), false, 'the store root was not created');
  });
});

/** The records A to F and the signals of WI-0037_REQ_003_AC_001, the `review.score` signals listed before the `accepted` ones. */
function summaryFixture(): { readonly records: Anything[]; readonly signals: Anything[] } {
  return {
    records: [
      record('run-a', '2026-06-10T10:00:00.000Z', { model: 'm1', durationMs: 10 }),
      record('run-b', '2026-06-10T11:00:00.000Z', { model: 'm1', durationMs: 20 }),
      record('run-c', '2026-06-10T12:00:00.000Z', { model: 'm1', status: 'provider_error', durationMs: 30 }),
      record('run-d', '2026-06-10T13:00:00.000Z', { model: 'm1', durationMs: 40 }),
      record('run-e', '2026-06-10T14:00:00.000Z', { model: 'm2', durationMs: 50 }),
      record('run-f', '2026-06-10T15:00:00.000Z', { model: 'm3', durationMs: 60 }),
    ],
    signals: [
      signal('run-a', 'review.score', 1),
      signal('run-a', 'review.score', 1),
      signal('run-a', 'review.score', 0.5),
      signal('run-b', 'review.score', 0.5),
      signal('run-x', 'review.score', 0),
      signal('run-c', 'accepted', 1),
      signal('run-e', 'accepted', 0),
    ],
  };
}

// SDLC-TEST-CASE: WI-0037-10000000_TC-SUMMARIZE-METRICS
test('WI-0037-10000000_TC-SUMMARIZE-METRICS summarizeRuns adds per-group metric count, mean, min, max and run share as run-summary/v2', () => {
  const { records, signals } = summaryFixture();
  const document = qualityLibrary.summarizeRuns(records, 'model', signals);
  const plain = qualityLibrary.summarizeRuns(records, 'model');
  assert.equal(document.schema, RUN_SUMMARY_V2_ID);
  assert.equal(document.schema, qualityLibrary.RUN_SUMMARY_SCHEMA);
  assert.equal(plain.schema, RUN_SUMMARY_V2_ID);
  assert.deepEqual(document.groups.map((group: Anything) => group.key), ['m1', 'm2', 'm3']);

  const [m1, m2, m3] = document.groups as Anything[];
  assert.deepEqual(m1.metrics, {
    accepted: { count: 1, mean: 1, min: 1, max: 1, runShare: 0.25 },
    'review.score': { count: 4, mean: 0.75, min: 0.5, max: 1, runShare: 0.5 },
  });
  assert.deepEqual(Object.keys(m1.metrics), ['accepted', 'review.score']);
  assert.deepEqual(m2.metrics, { accepted: { count: 1, mean: 0, min: 0, max: 0, runShare: 1 } });
  assert.deepEqual(m3.metrics, {});
  for (const group of plain.groups as Anything[]) assert.deepEqual(group.metrics, {});
  for (const [index, group] of (document.groups as Anything[]).entries()) {
    const { metrics: _metrics, ...rest } = group;
    const { metrics: _plainMetrics, ...plainRest } = plain.groups[index];
    assert.deepEqual(rest, plainRest);
  }
  assert.equal(qualityLibrary.summarizeRuns([], 'model', signals).groups.length, 0);
});

// SDLC-TEST-CASE: WI-0037-10000000_TC-SUMMARY-V2-SCHEMA
test('WI-0037-10000000_TC-SUMMARY-V2-SCHEMA run-summary/v2 is closed, matches the summarizeRuns documents and rejects malformed metric entries', async () => {
  const { schema, validate } = await compile('schemas/run-summary/v2/run-summary.schema.json');
  assert.equal(schema.$id, RUN_SUMMARY_V2_ID);
  assert.equal(schema.$id, qualityLibrary.RUN_SUMMARY_SCHEMA);
  assert.ok(Array.isArray(schema.examples) && schema.examples.length > 0, 'the schema carries examples');
  for (const example of schema.examples as unknown[]) assert.equal(validate(example), true, JSON.stringify(example));

  const { records, signals } = summaryFixture();
  const document = qualityLibrary.summarizeRuns(records, 'model', signals);
  for (const valid of [document, qualityLibrary.summarizeRuns(records, 'model'), qualityLibrary.summarizeRuns([], 'model')]) {
    assert.equal(validate(valid), true, JSON.stringify(valid));
  }

  const changed = (change: (copy: Anything) => void): Anything => {
    const copy = JSON.parse(JSON.stringify(document)) as Anything;
    change(copy);
    return copy;
  };
  const metrics = (copy: Anything): Anything => copy.groups[0].metrics;
  const rejected: readonly (readonly [string, Anything])[] = [
    ['a group without metrics', changed((copy) => { delete copy.groups[0].metrics; })],
    ['an added member of a metrics entry', changed((copy) => { metrics(copy).accepted.extra = 1; })],
    ['an entry without runShare', changed((copy) => { delete metrics(copy).accepted.runShare; })],
    ['a count of 0', changed((copy) => { metrics(copy).accepted.count = 0; })],
    ['a runShare of 0', changed((copy) => { metrics(copy).accepted.runShare = 0; })],
    ['a runShare of 1.5', changed((copy) => { metrics(copy).accepted.runShare = 1.5; })],
    ['the metric name a..b', changed((copy) => { metrics(copy)['a..b'] = { count: 1, mean: 1, min: 1, max: 1, runShare: 1 }; })],
    ['the run-summary/v1 identifier', changed((copy) => { copy.schema = RUN_SUMMARY_V1_ID; })],
  ];
  for (const [name, invalid] of rejected) assert.equal(validate(invalid), false, name);
});

/** The records of two models and the signals of two metrics for the runs of the first model. */
function cliSummaryFixture(): { readonly records: Anything[]; readonly signals: Anything[] } {
  return {
    records: [
      record('run-1', '2026-06-10T10:00:00.000Z', { model: 'm1' }),
      record('run-2', '2026-06-11T10:00:00.000Z', { model: 'm1' }),
      record('run-3', '2026-06-12T10:00:00.000Z', { model: 'm2' }),
      record('run-4', '2026-06-13T10:00:00.000Z', { model: 'm1' }),
    ],
    signals: [
      signal('run-1', 'accepted', 1),
      signal('run-2', 'review.score', 0.25),
      signal('run-4', 'review.score', 0.75),
      signal('run-4', 'accepted', 0),
    ],
  };
}

// SDLC-TEST-CASE: WI-0037-10000000_TC-SUMMARY-CLI-METRICS
test('WI-0037-10000000_TC-SUMMARY-CLI-METRICS llm runs summary prints the per-metric values in json and in the table', async () => {
  await withRoot(async (root) => {
    const { records, signals } = cliSummaryFixture();
    await seed(root, records, signals);
    const before = await snapshot(root);
    const { validate } = await compile('schemas/run-summary/v2/run-summary.schema.json');

    const json = await run(['runs', 'summary', '--by', 'model', '--format=json']);
    assert.equal(json.exitCode, 0);
    assert.equal(json.stderr, '');
    const document = JSON.parse(json.stdout) as Anything;
    assert.equal(validate(document), true);
    assert.deepEqual(document, qualityLibrary.summarizeRuns(records, 'model', signals));
    assert.deepEqual(document.groups.map((group: Anything) => Object.keys(group.metrics)), [['accepted', 'review.score'], []]);
    assert.deepEqual(document.groups[0].metrics.accepted, { count: 2, mean: 0.5, min: 0, max: 1, runShare: 2 / 3 });

    // `--limit 1` keeps the newest run, run-4, and only its signals.
    const limited = await run(['runs', 'summary', '--by', 'model', '--format=json', '--limit', '1']);
    assert.equal(limited.exitCode, 0);
    assert.equal(limited.stderr, '');
    const newest = JSON.parse(limited.stdout) as Anything;
    assert.equal(validate(newest), true);
    assert.deepEqual(newest, qualityLibrary.summarizeRuns([records[3]!], 'model', [signals[2]!, signals[3]!]));
    assert.deepEqual(newest.groups[0].metrics.accepted, { count: 1, mean: 0, min: 0, max: 0, runShare: 1 });

    const table = await run(['runs', 'summary', '--by', 'model']);
    assert.equal(table.exitCode, 0);
    assert.equal(table.stderr, '');
    const rows = lines(table.stdout).map(cells);
    assert.equal(rows.length, 3);
    assert.equal(rows[0]!.at(-1), 'metrics');
    const entry = (name: string, metric: Anything): string => `${name}:count=${metric.count},mean=${metric.mean},min=${metric.min},max=${metric.max},runShare=${metric.runShare}`;
    const first = document.groups[0].metrics;
    assert.equal(rows[1]!.at(-1), [entry('accepted', first.accepted), entry('review.score', first['review.score'])].join(';'));
    assert.equal(rows[2]!.at(-1), '-');
    assert.deepEqual(await snapshot(root), before);
  });
});

// SDLC-TEST-CASE: WI-0037-10000000_TC-STORE-WITHOUT-SIGNALS
test('WI-0037-10000000_TC-STORE-WITHOUT-SIGNALS a store without readSignals has no signals in show, the metric filter and the summary', async () => {
  const records = [record('run-1', '2026-06-10T10:00:00.000Z', { model: 'm1' }), record('run-2', '2026-06-11T10:00:00.000Z', { model: 'm2' })];
  const type = `wi0037-without-signals-${process.pid}`;
  RunStoreFactory.register(type, () => ({
    async append() {},
    async read(runId: string) { return records.find((entry) => entry.runId === runId) as never; },
    async *iterate() { for (const entry of records) yield { record: entry as never }; },
  }));
  await withRoot(async () => {
    const shown = await run(['runs', 'show', 'run-1']);
    assert.equal(shown.exitCode, 0);
    assert.equal(shown.stderr, '');
    assert.equal(lines(shown.stdout).length, 1);
    assert.deepEqual(JSON.parse(shown.stdout), records[0]);

    const listed = await run(['runs', '--metric', 'accepted']);
    assert.equal(listed.exitCode, 0);
    assert.equal(listed.stderr, '');
    assert.equal(lines(listed.stdout).length, 1);
    assert.deepEqual(cells(listed.stdout), ['RUN_ID', 'STARTED_AT', 'STATUS', 'REQUEST', 'PROVIDER', 'MODEL', 'DURATION_MS']);

    const summary = await run(['runs', 'summary', '--by', 'model', '--format=json']);
    assert.equal(summary.exitCode, 0);
    assert.equal(summary.stderr, '');
    const document = JSON.parse(summary.stdout) as Anything;
    assert.equal(document.groups.length, 2);
    for (const group of document.groups) assert.deepEqual(group.metrics, {});
  }, type);
});

// SDLC-TEST-CASE: WI-0037-10000000_TC-SIGNAL-READ-FAILURE
test('WI-0037-10000000_TC-SIGNAL-READ-FAILURE a signal line that cannot be read is a configuration error of each command, and llm runs without --metric is unaffected', async () => {
  await withRoot(async (root) => {
    const { records, signals } = metricFixture();
    await seed(root, records, signals);
    const signalDirectory = join(root, 'signals');
    const [file] = await readdir(signalDirectory);
    const path = join(signalDirectory, file!);
    const before = (await readFile(path, 'utf8')).split('\n').length - 1;
    await appendFile(path, `${JSON.stringify({ schema: SIGNAL_ID, runId: 'run-a', metric: 'accepted', source: 'consumer', recordedAt: '2026-06-20T10:00:00.000Z' })}\n`);
    const snapshotBefore = await snapshot(root);

    for (const args of [['runs', 'show', 'run-a'], ['runs', '--metric', 'accepted'], ['runs', 'summary', '--by', 'model']]) {
      const result = await run(args);
      assert.equal(result.exitCode, 1, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
      const parsed = envelope(result);
      assert.deepEqual([parsed.status, parsed.errors[0]!.code, parsed.errors[0]!.phase], ['configuration_error', 'SOURCE_RESOLUTION_FAILED', 'source-resolution'], args.join(' '));
      assert.ok(parsed.errors[0]!.message.includes(path), parsed.errors[0]!.message);
      assert.ok(parsed.errors[0]!.message.includes(`line ${before + 1}`), parsed.errors[0]!.message);
    }
    await assert.rejects(qualityLibrary.selectRuns(storeOf(root), { metric: { name: 'accepted' } }), (error: Anything) => error.message.includes(path));

    const listed = await run(['runs']);
    assert.equal(listed.exitCode, 0);
    assert.equal(listed.stderr, '');
    assert.deepEqual(tableIds(listed.stdout), ['run-d', 'run-c', 'run-b', 'run-a']);
    assert.deepEqual(await snapshot(root), snapshotBefore);
  });
});

// SDLC-TEST-CASE: WI-0037-10000000_TC-HELP
test('WI-0037-10000000_TC-HELP llm runs -h documents --metric with its form and operators', async () => {
  const result = await run(['runs', '-h']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, '');
  for (const text of ['--metric', '<name>[<op><value>]', '!=', '<=', '>=', ' = ', ' < ', ' > ', '--request', '--variant', '--model', '--provider', '--status', '--tag', '--since', '--until', '--limit', '--format']) {
    assert.ok(result.stdout.includes(text), `the help names ${JSON.stringify(text)}`);
  }
});
