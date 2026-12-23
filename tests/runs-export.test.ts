import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { RunStoreFactory, type RunStore, type RunStoreEntry } from '../src/run-store.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const RUN_EXPORT_ID = 'https://schemas.handschuh.dev/llm/run-export/v1';
const RUN_RECORD_ID = 'https://schemas.handschuh.dev/llm/run-record/v1';
const RUN_RECORD_V2_ID = 'https://schemas.handschuh.dev/llm/run-record/v2';
const RUN_RECORD_V3_ID = 'https://schemas.handschuh.dev/llm/run-record/v3';
const SIGNAL_ID = 'https://schemas.handschuh.dev/llm/signal/v1';
const DIGEST_1 = '1'.repeat(64);
const DIGEST_2 = '2'.repeat(64);
const DIGEST_3 = '3'.repeat(64);
const PLAIN_STORE_TYPE = 'runs-export-test-plain';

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
  const base = await mkdtemp(join(tmpdir(), 'llm-runs-export-'));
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

function storeOf(root: string): RunStore {
  return RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
}

/** Append the records and then the signals to the jsonl store of `root`, in the given order. */
async function seed(root: string, records: readonly Record_[], signals: readonly Record_[] = []): Promise<void> {
  const store = storeOf(root);
  for (const entry of records) await store.append(entry as never);
  for (const entry of signals) await store.appendSignal!(entry as never);
}

const lines = (text: string): string[] => text.split('\n').filter((entry) => entry !== '');
const parsed = (text: string): Record_[] => lines(text).map((entry) => JSON.parse(entry) as Record_);
const ids = (envelopes: readonly Record_[]): string[] => envelopes.map((entry) => (entry.kind === 'run' ? entry.run.runId : `${entry.signal.runId}/${entry.signal.metric}`));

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

interface SchemaKit {
  readonly schema: Record_;
  readonly validate: ValidateFunction;
}

/** run-export/v1 compiled in one Ajv 2020 instance after the schemas it references were added. */
async function compiledSchema(): Promise<SchemaKit> {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  for (const path of ['schemas/run-record/v1/run-record.schema.json', 'schemas/run-record/v2/run-record.schema.json', 'schemas/run-record/v3/run-record.schema.json', 'schemas/run-record/v4/run-record.schema.json', 'schemas/run-record/v5/run-record.schema.json', 'schemas/signal/v1/signal.schema.json']) {
    ajv.addSchema(JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Record_);
  }
  const schema = JSON.parse(await readFile(join(repositoryRoot, 'schemas/run-export/v1/run-export.schema.json'), 'utf8')) as Record_;
  return { schema, validate: ajv.compile(schema) };
}

/** Assert that every line validates against run-export/v1. */
async function assertValidLines(text: string): Promise<void> {
  const { validate } = await compiledSchema();
  for (const [index, envelope] of parsed(text).entries()) {
    assert.equal(validate(envelope), true, `line ${index + 1}: ${JSON.stringify(validate.errors)}`);
  }
}

function usageEnvelope(captured: Captured): { status: string; errors: { code: string; phase: string; message: string }[] } {
  const value = JSON.parse(captured.stderr) as { status: string; errors: { code: string; phase: string; message: string }[] };
  assert.equal(value.errors.length, 1);
  return value;
}

/** Records that differ in every member the filter reads, one of them recent; run-c lacks requestName, provider and variant. */
function fixtureRecords(): Record_[] {
  const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  return [
    record('run-a', '2026-06-10T10:00:00.000Z', { requestName: 'alpha', variant: { digest: DIGEST_1, name: 'concise' }, model: 'm1', provider: 'p1', status: 'success', tags: { team: 'core', run: '1' } }),
    record('run-b', '2026-06-11T10:00:00.000Z', { requestName: 'beta', variant: { digest: DIGEST_2 }, model: 'm1', provider: 'p2', status: 'provider_error', tags: { team: 'core' } }),
    record('run-c', '2026-06-12T10:00:00.000Z', { model: 'm2', status: 'success' }),
    record('run-d', '2026-06-13T10:00:00.000Z', { requestName: 'alpha', model: 'm2', provider: 'p1', status: 'success', tags: { team: 'core', run: '1' } }),
    record('run-e', '2026-06-14T10:00:00.000Z', { requestName: 'beta', variant: { digest: DIGEST_3, name: 'terse' }, model: 'm1', provider: 'p1', status: 'provider_error', tags: { team: 'ops' } }),
    record('run-recent', recent, { requestName: 'alpha', model: 'm1', provider: 'p1' }),
  ];
}

function fixtureSignals(): Record_[] {
  return [
    signal('run-a', 'review.accepted', 1),
    signal('run-c', 'review.accepted', 0),
    signal('run-c', 'review.score', 4),
    signal('run-e', 'review.accepted', 1),
    signal('run-recent', 'review.accepted', 1),
  ];
}

// SDLC-TEST-CASE: WI-0044-10000000_TC-SCHEMA
test('WI-0044-10000000_TC-SCHEMA run-export/v1 compiles, its examples validate, its negative examples fail, and the listed envelopes are judged as the contract says', async () => {
  const { schema, validate } = await compiledSchema();
  assert.equal(schema.$id, RUN_EXPORT_ID);
  assert.ok(schema.examples.length >= 2);
  const kinds = schema.examples.map((example: Record_) => example.kind);
  assert.ok(kinds.includes('run') && kinds.includes('signal'));
  for (const [index, example] of schema.examples.entries()) assert.equal(validate(example), true, `example ${index + 1}: ${JSON.stringify(validate.errors)}`);
  for (const negative of schema['x-negativeExamples']) assert.equal(validate(negative.data), false, `negative example ${negative.name}: ${negative.reason}`);

  const run_ = record('run-1', '2026-06-10T10:00:00.000Z');
  const signal_ = signal('run-1', 'review.accepted', 1);
  assert.equal(validate({ schema: RUN_EXPORT_ID, kind: 'run', run: run_ }), true);
  assert.equal(validate({ schema: RUN_EXPORT_ID, kind: 'signal', signal: signal_ }), true);
  // A record that notes how a variant was chosen is a run-record/v2 document, and is exported as stored.
  const variantRun = record('run-2', '2026-06-10T10:00:00.000Z', { schema: RUN_RECORD_V2_ID, variant: { digest: DIGEST_1, name: 'concise', selection: 'explicit' } });
  assert.equal(validate({ schema: RUN_EXPORT_ID, kind: 'run', run: variantRun }), true, JSON.stringify(validate.errors));

  // A record of a request whose data policy stores content is a run-record/v3 document, and is exported as stored.
  const contentRun = record('run-3', '2026-06-10T10:00:00.000Z', { schema: RUN_RECORD_V3_ID, content: { parameters: { topic: 'alpha' }, output: 'done' } });
  assert.equal(validate({ schema: RUN_EXPORT_ID, kind: 'run', run: contentRun }), true, JSON.stringify(validate.errors));

  const { usage: _usage, ...withoutUsage } = run_;
  const rejected: readonly (readonly [string, unknown])[] = [
    ['no schema', { kind: 'run', run: run_ }],
    ['no kind', { schema: RUN_EXPORT_ID, run: run_ }],
    ['another schema identifier', { schema: 'https://schemas.handschuh.dev/llm/run-export/v2', kind: 'run', run: run_ }],
    ['kind trace', { schema: RUN_EXPORT_ID, kind: 'trace', run: run_ }],
    ['kind run without run', { schema: RUN_EXPORT_ID, kind: 'run' }],
    ['kind run with a signal besides run', { schema: RUN_EXPORT_ID, kind: 'run', run: run_, signal: signal_ }],
    ['kind signal without signal', { schema: RUN_EXPORT_ID, kind: 'signal' }],
    ['kind signal with a run besides signal', { schema: RUN_EXPORT_ID, kind: 'signal', signal: signal_, run: run_ }],
    ['kind signal holding a run record', { schema: RUN_EXPORT_ID, kind: 'signal', signal: run_ }],
    ['kind run holding a signal', { schema: RUN_EXPORT_ID, kind: 'run', run: signal_ }],
    ['an undefined member', { schema: RUN_EXPORT_ID, kind: 'run', run: run_, extra: true }],
    ['a run record without usage', { schema: RUN_EXPORT_ID, kind: 'run', run: withoutUsage }],
    ['a signal whose value is the string "1"', { schema: RUN_EXPORT_ID, kind: 'signal', signal: { ...signal_, value: '1' } }],
    ['a line that is not an object', [{ schema: RUN_EXPORT_ID, kind: 'run', run: run_ }]],
  ];
  for (const [name, envelope] of rejected) assert.equal(validate(envelope), false, name);
});

// SDLC-TEST-CASE: WI-0044-10000000_TC-EXPORT-CONTENT
test('WI-0044-10000000_TC-EXPORT-CONTENT llm runs export prints each run as stored, newest first, directly followed by its signals, and only the runs for a store without signal methods', async () => {
  await withRoot(async (root) => {
    const records = [
      record('run-old', '2026-06-10T10:00:00.000Z', { requestName: 'alpha' }),
      record('run-mid', '2026-06-11T10:00:00.000Z'),
      record('run-new', '2026-06-12T10:00:00.000Z', { variant: { digest: DIGEST_1 }, tags: { team: 'core' } }),
    ];
    await seed(root, records, [signal('run-new', 'review.accepted', 1), signal('run-old', 'review.accepted', 0), signal('run-new', 'review.score', 4)]);
    const store = storeOf(root);

    const exported = await run(['runs', 'export']);
    assert.deepEqual([exported.exitCode, exported.stderr], [0, '']);
    const envelopes = parsed(exported.stdout);
    assert.equal(envelopes.length, 6);
    await assertValidLines(exported.stdout);
    const [newest, oldest] = [await store.readSignals!('run-new'), await store.readSignals!('run-old')];
    assert.equal(newest.length, 2);
    assert.deepEqual(envelopes.map((entry) => entry.kind), ['run', 'signal', 'signal', 'run', 'run', 'signal']);
    assert.deepEqual(envelopes[0]!.run, records[2]);
    assert.deepEqual([envelopes[1]!.signal, envelopes[2]!.signal], newest);
    assert.deepEqual(envelopes[3]!.run, records[1]);
    assert.deepEqual(envelopes[4]!.run, records[0]);
    assert.deepEqual(envelopes[5]!.signal, oldest[0]);
    assert.deepEqual(envelopes.map((entry) => entry.schema), Array(6).fill(RUN_EXPORT_ID));
    assert.ok(envelopes.every((entry) => (entry.kind === 'run' ? !('signal' in entry) : !('run' in entry))));

    // A store type that implements only `append`, `read` and `iterate` contributes run envelopes alone.
    const plain: Record_[] = [];
    const plainStore: RunStore = {
      async append(entry) { plain.push(entry); },
      async read(runId) { return plain.find((entry) => entry.runId === runId) as never; },
      async *iterate(): AsyncGenerator<RunStoreEntry> { for (const entry of plain) yield { record: entry as never }; },
    };
    RunStoreFactory.register(PLAIN_STORE_TYPE, () => plainStore);
    for (const entry of records) await plainStore.append(entry as never);
    process.env.LLM_RUN_STORE = PLAIN_STORE_TYPE;
    const plainExport = await run(['runs', 'export']);
    assert.deepEqual([plainExport.exitCode, plainExport.stderr], [0, '']);
    const plainEnvelopes = parsed(plainExport.stdout);
    await assertValidLines(plainExport.stdout);
    assert.deepEqual(plainEnvelopes.map((entry) => entry.kind), ['run', 'run', 'run']);
    assert.deepEqual(plainEnvelopes.map((entry) => entry.run), [records[2], records[1], records[0]]);
  });
});

// SDLC-TEST-CASE: WI-0044-10000000_TC-EXPORT-VARIANT-RUN
test('WI-0044-10000000_TC-EXPORT-VARIANT-RUN a run-record/v2 record of a run with a chosen variant is exported as stored and validates against run-export/v1', async () => {
  await withRoot(async (root) => {
    const v2 = record('run-v2', '2026-06-12T10:00:00.000Z', { schema: RUN_RECORD_V2_ID, requestName: 'alpha', variant: { digest: DIGEST_1, name: 'concise', selection: 'explicit' } });
    const v1 = record('run-v1', '2026-06-11T10:00:00.000Z', { requestName: 'alpha', variant: { digest: DIGEST_2 } });
    await seed(root, [v1, v2], [signal('run-v2', 'review.accepted', 1)]);
    const exported = await run(['runs', 'export', '--variant', 'concise']);
    assert.deepEqual([exported.exitCode, exported.stderr], [0, '']);
    await assertValidLines(exported.stdout);
    const envelopes = parsed(exported.stdout);
    assert.deepEqual(envelopes.map((entry) => entry.kind), ['run', 'signal']);
    assert.deepEqual(envelopes[0]!.run, v2);
    const all = await run(['runs', 'export']);
    await assertValidLines(all.stdout);
    assert.deepEqual(ids(parsed(all.stdout)), ['run-v2', 'run-v2/review.accepted', 'run-v1']);
  });
});

// SDLC-TEST-CASE: WI-0044-10000000_TC-EXPORT-DATA-POLICY-RUN
test('WI-0044-10000000_TC-EXPORT-DATA-POLICY-RUN a run-record/v3 record that holds stored content is exported as stored and validates against run-export/v1', async () => {
  await withRoot(async (root) => {
    const v3 = record('run-v3', '2026-06-12T10:00:00.000Z', { schema: RUN_RECORD_V3_ID, requestName: 'alpha', content: { parameters: { topic: 'alpha' }, output: 'done' } });
    const v1 = record('run-v1', '2026-06-11T10:00:00.000Z', { requestName: 'alpha' });
    await seed(root, [v1, v3], [signal('run-v3', 'review.accepted', 1)]);
    const exported = await run(['runs', 'export']);
    assert.deepEqual([exported.exitCode, exported.stderr], [0, '']);
    await assertValidLines(exported.stdout);
    const envelopes = parsed(exported.stdout);
    assert.deepEqual(ids(envelopes), ['run-v3', 'run-v3/review.accepted', 'run-v1']);
    assert.deepEqual(envelopes[0]!.run, v3);
  });
});

// SDLC-TEST-CASE: WI-0044-10000000_TC-EXPORT-FILTERS
test('WI-0044-10000000_TC-EXPORT-FILTERS llm runs export selects the runs llm runs lists for the same filter options, and only their signals', async () => {
  await withRoot(async (root) => {
    await seed(root, fixtureRecords(), fixtureSignals());
    const store = storeOf(root);
    const optionSets: readonly (readonly string[])[] = [
      ['--request', 'alpha'],
      ['--variant', DIGEST_1],
      ['--variant', 'terse'],
      ['--model', 'm1'],
      ['--provider=p1'],
      ['--status', 'provider_error'],
      ['--tag', 'team=core', '--tag', 'run=1'],
      ['--since', '2026-06-12T10:00:00.000Z'],
      ['--until', '2026-06-12T10:00:00.000Z'],
      ['--since', '24h'],
      ['--until', '24h'],
      ['--limit', '2'],
      ['--model', 'm1', '--status', 'provider_error'],
      ['--request=alpha', '--limit=2'],
      ['--request', 'nobody'],
    ];
    for (const options of optionSets) {
      const listed = parsed((await run(['runs', '--format=jsonl', ...options])).stdout);
      const exported = await run(['runs', 'export', ...options]);
      const label = options.join(' ');
      assert.deepEqual([exported.exitCode, exported.stderr], [0, ''], label);
      await assertValidLines(exported.stdout);
      const envelopes = parsed(exported.stdout);
      assert.deepEqual(envelopes.filter((entry) => entry.kind === 'run').map((entry) => entry.run), listed, label);
      const expected: string[] = [];
      for (const entry of listed) {
        expected.push(entry.runId);
        for (const each of await store.readSignals!(entry.runId)) expected.push(`${entry.runId}/${each.metric}`);
      }
      assert.deepEqual(ids(envelopes), expected, label);
    }
    // The option sets select different runs, so the comparison above is not vacuous.
    const selected: string[][] = [];
    for (const options of optionSets) selected.push(ids(parsed((await run(['runs', 'export', ...options])).stdout)));
    assert.ok(new Set(selected.map((entry) => entry.join(','))).size > 8);
    assert.deepEqual(ids(parsed((await run(['runs', 'export', '--since', '24h'])).stdout)), ['run-recent', 'run-recent/review.accepted']);
  });
});

// SDLC-TEST-CASE: WI-0044-10000000_TC-OUTPUT-FILE
test('WI-0044-10000000_TC-OUTPUT-FILE llm runs export --output writes the bytes llm runs export prints to the file, replacing its content, and an empty export leaves an empty file', async () => {
  await withRoot(async (root, base) => {
    await seed(root, fixtureRecords(), fixtureSignals());
    const reference = await run(['runs', 'export']);
    assert.equal(reference.exitCode, 0);
    assert.ok(reference.stdout.length > 0);

    const first = join(base, 'first.jsonl');
    const second = join(base, 'second.jsonl');
    await writeFile(first, 'other content that the export replaces\n'.repeat(500));
    for (const [args, path] of [[['runs', 'export', '--output', first], first], [['runs', 'export', `--output=${second}`], second]] as const) {
      const result = await run(args);
      assert.deepEqual([result.exitCode, result.stdout, result.stderr], [0, '', ''], args.join(' '));
      assert.equal(await readFile(path, 'utf8'), reference.stdout, args.join(' '));
    }

    const nothing = await run(['runs', 'export', '--request', 'nobody']);
    assert.deepEqual([nothing.exitCode, nothing.stdout, nothing.stderr], [0, '', '']);
    const empty = join(base, 'empty.jsonl');
    const emptied = await run(['runs', 'export', '--request', 'nobody', '--output', empty]);
    assert.deepEqual([emptied.exitCode, emptied.stdout, emptied.stderr], [0, '', '']);
    assert.equal(await readFile(empty, 'utf8'), '');
    await writeFile(first, 'old\n');
    assert.equal((await run(['runs', 'export', '--request', 'nobody', '--output', first])).exitCode, 0);
    assert.equal(await readFile(first, 'utf8'), '');
  });
});

// SDLC-TEST-CASE: WI-0044-10000000_TC-STABLE-ORDER
test('WI-0044-10000000_TC-STABLE-ORDER the export is newest first with equal start times by ascending run ID, --limit cuts that order, and two exports are byte-identical', async () => {
  await withRoot(async (root) => {
    const same = '2026-06-10T10:00:00.000Z';
    // Appended in descending run ID order, which is the order a store that keeps ties in append order would yield.
    const records = [record('run-c', same), record('run-b', same), record('run-a', same), record('run-d', '2026-06-11T10:00:00.000Z')];
    await seed(root, records, ['run-c', 'run-b', 'run-a', 'run-d'].map((runId) => signal(runId, 'review.accepted', 1)));

    const first = await run(['runs', 'export']);
    const again = await run(['runs', 'export']);
    assert.deepEqual([first.exitCode, first.stderr], [0, '']);
    assert.deepEqual(ids(parsed(first.stdout)), ['run-d', 'run-d/review.accepted', 'run-a', 'run-a/review.accepted', 'run-b', 'run-b/review.accepted', 'run-c', 'run-c/review.accepted']);
    assert.equal(again.stdout, first.stdout);

    const limited = await run(['runs', 'export', '--limit', '2']);
    assert.deepEqual([limited.exitCode, limited.stderr], [0, '']);
    assert.deepEqual(ids(parsed(limited.stdout)), ['run-d', 'run-d/review.accepted', 'run-a', 'run-a/review.accepted']);

    // `selectRuns` keeps the later record of the store first among equal start times; a store appended in ascending order must still export ascending.
    const other = join(dirname(root), 'ascending');
    process.env.LLM_RUN_STORE_ROOT = other;
    await seed(other, [record('run-a', same), record('run-b', same), record('run-c', same)]);
    assert.deepEqual(ids(parsed((await run(['runs', 'export'])).stdout)), ['run-a', 'run-b', 'run-c']);
    assert.deepEqual(ids(parsed((await run(['runs', 'export', '--limit', '1'])).stdout)), ['run-a']);
  });
});

// SDLC-TEST-CASE: WI-0044-10000000_TC-READ-ONLY
test('WI-0044-10000000_TC-READ-ONLY llm runs export changes nothing under the store root and creates nothing for a root that does not exist', async () => {
  await withRoot(async (root, base) => {
    await seed(root, fixtureRecords(), fixtureSignals());
    await appendFile(join(root, '2026-06-11.jsonl'), 'this is not json\n');
    const before = await snapshot(root);
    assert.ok(before.size > 1);
    assert.ok([...before.keys()].some((name) => name.startsWith('signals')));

    const everyOption = ['runs', 'export', '--request', 'alpha', '--variant', DIGEST_1, '--model', 'm1', '--provider', 'p1', '--status', 'success', '--tag', 'team=core', '--tag', 'run=1', '--since', '2026-01-01', '--until', '2027-01-01', '--limit', '5'];
    const outside = join(base, 'out.jsonl');
    for (const args of [everyOption, [...everyOption, '--output', outside], ['runs', 'export'], ['runs', 'export', '--output', outside]]) {
      await run(args);
      assert.deepEqual(await snapshot(root), before, args.join(' '));
    }
    assert.deepEqual((await readdir(base)).sort(), ['out.jsonl', 'runs']);
  });
  await withRoot(async (root, base) => {
    assert.equal(existsSync(root), false);
    const result = await run(['runs', 'export']);
    assert.deepEqual([result.exitCode, result.stdout, result.stderr], [0, '', '']);
    assert.equal(existsSync(root), false);
    assert.deepEqual(await readdir(base), []);
  });
});

// SDLC-TEST-CASE: WI-0044-10000000_TC-USAGE-ERRORS
test('WI-0044-10000000_TC-USAGE-ERRORS arguments llm runs refuses, --format, a missing or repeated --output and a further argument are usage errors that write nothing', async () => {
  await withRoot(async (root, base) => {
    await seed(root, fixtureRecords(), fixtureSignals());
    const invalid: readonly (readonly string[])[] = [
      ['runs', 'export', '--format=jsonl'],
      ['runs', 'export', '--bogus'],
      ['runs', 'export', '--limit', '0'],
      ['runs', 'export', '--since', 'yesterday'],
      ['runs', 'export', '--tag', 'novalue'],
      ['runs', 'export', '--output'],
      ['runs', 'export', '--output', join(base, 'a.jsonl'), '--output', join(base, 'b.jsonl')],
      ['runs', 'export', 'extra'],
    ];
    for (const args of invalid) {
      const given = args.filter((_value, index) => args[index - 1] === '--output');
      const full = args.includes('--output') ? args : [...args, '--output', join(base, 'unused.jsonl')];
      const result = await run(full);
      const label = full.join(' ');
      assert.equal(result.exitCode, 2, label);
      assert.equal(result.stdout, '', label);
      const envelope = usageEnvelope(result);
      assert.deepEqual([envelope.status, envelope.errors[0]!.code], ['input_invalid', 'REQUEST_INVALID'], label);
      for (const path of [...given, join(base, 'unused.jsonl')]) assert.equal(existsSync(path), false, `${label}: ${path}`);
    }
    assert.deepEqual(await readdir(base), ['runs']);
  });
});

// SDLC-TEST-CASE: WI-0044-10000000_TC-FAILURES
test('WI-0044-10000000_TC-FAILURES an unresolvable store, an unwritable --output file and unreadable store lines are reported as the store and llm runs report them', async () => {
  await withRoot(async (root, base) => {
    const output = join(base, 'relative.jsonl');
    process.env.LLM_RUN_STORE_ROOT = 'relative/runs';
    const unresolved = await run(['runs', 'export', '--output', output]);
    assert.equal(unresolved.exitCode, 1);
    assert.equal(unresolved.stdout, '');
    const configuration = usageEnvelope(unresolved);
    assert.deepEqual([configuration.status, configuration.errors[0]!.code, configuration.errors[0]!.phase], ['configuration_error', 'CONFIGURATION_INVALID', 'configuration']);
    assert.equal(existsSync(output), false);

    process.env.LLM_RUN_STORE_ROOT = root;
    await seed(root, [record('run-a', '2026-06-10T10:00:00.000Z'), record('run-b', '2026-06-11T10:00:00.000Z'), record('run-c', '2026-06-12T10:00:00.000Z')], [signal('run-a', 'review.accepted', 1), signal('run-b', 'review.accepted', 1), signal('run-c', 'review.accepted', 1)]);
    const directory = join(base, 'a-directory');
    await mkdir(directory);
    const unwritable = await run(['runs', 'export', '--output', directory]);
    assert.equal(unwritable.exitCode, 1);
    assert.equal(unwritable.stdout, '');
    const sourceFailure = usageEnvelope(unwritable);
    assert.deepEqual([sourceFailure.status, sourceFailure.errors[0]!.code, sourceFailure.errors[0]!.phase], ['configuration_error', 'SOURCE_RESOLUTION_FAILED', 'source-resolution']);
    assert.ok(sourceFailure.errors[0]!.message.includes(directory));

    // One invalid run-record line, and one invalid signal line that holds the run ID of a valid run (run-b).
    const runFile = join(root, '2026-06-10.jsonl');
    await appendFile(runFile, 'this is not json\n');
    const runLine = (await readFile(runFile, 'utf8')).split('\n').length - 1;
    const signalFile = (await readdir(join(root, 'signals')))[0]!;
    const signalPath = join(root, 'signals', signalFile);
    await appendFile(signalPath, `${JSON.stringify({ ...signal('run-b', 'review.score', 1), value: '1' })}\n`);
    const signalLine = (await readFile(signalPath, 'utf8')).split('\n').length - 1;

    const partial = await run(['runs', 'export']);
    assert.equal(partial.exitCode, 1);
    assert.ok(partial.stderr.includes(`${runFile}:${runLine}`), partial.stderr);
    assert.ok(partial.stderr.includes(signalPath) && partial.stderr.includes(`line ${signalLine}`), partial.stderr);
    assert.deepEqual(ids(parsed(partial.stdout)), ['run-c', 'run-c/review.accepted', 'run-b', 'run-a', 'run-a/review.accepted']);
    await assertValidLines(partial.stdout);
  });
});

// SDLC-TEST-CASE: WI-0044-10000000_TC-HELP
test('WI-0044-10000000_TC-HELP llm -h lists llm runs export and llm runs -h documents it and --output', async () => {
  await withRoot(async () => {
    const general = await run(['-h']);
    assert.deepEqual([general.exitCode, general.stderr], [0, '']);
    const usage = lines(general.stdout).map((entry) => entry.trimStart());
    assert.ok(usage.some((entry) => entry.startsWith('llm runs export')));
    for (const existing of ['llm runs ', 'llm runs show', 'llm req <request-name> [--parameters', 'llm summarize --path', 'llm <prompt>  # continue']) {
      assert.ok(usage.some((entry) => entry.startsWith(existing)), existing);
    }
    for (const flag of ['-h', '--help']) {
      const result = await run(['runs', flag]);
      assert.deepEqual([result.exitCode, result.stderr], [0, ''], flag);
      assert.ok(result.stdout.includes('llm runs export'), flag);
      assert.ok(result.stdout.includes('--output'), flag);
    }
  });
});
