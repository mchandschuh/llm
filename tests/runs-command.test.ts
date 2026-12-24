import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main } from '../src/cli.js';
// Looked up at call time, so the file also loads against a source that has no run filter yet.
import * as library from '../src/index.js';
import { RunStoreFactory, type RunStore } from '../src/run-store.js';

const RUN_RECORD_ID = 'https://schemas.handschuh.dev/llm/run-record/v1';
const DIGEST_1 = '1'.repeat(64);
const DIGEST_2 = '2'.repeat(64);
const DIGEST_3 = '3'.repeat(64);
const HEADER = ['RUN_ID', 'STARTED_AT', 'STATUS', 'REQUEST', 'PROVIDER', 'MODEL', 'DURATION_MS'];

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

interface Selection {
  readonly runs: readonly Record_[];
  readonly invalid: readonly Record_[];
}

const filterLibrary = library as unknown as {
  selectRuns: (store: RunStore, filter?: RunFilterShape) => Promise<Selection>;
  parseRunTime: (text: string, now: Date) => Date | undefined;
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
  const base = await mkdtemp(join(tmpdir(), 'llm-runs-'));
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

function storeOf(root: string): RunStore {
  return RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
}

async function seed(root: string, records: readonly Record_[]): Promise<void> {
  const store = storeOf(root);
  for (const entry of records) await store.append(entry as never);
}

/** Five records that differ in every member the filter reads; run-c lacks requestName, provider and variant. */
function fixtureRecords(): Record_[] {
  return [
    record('run-a', '2026-06-10T10:00:00.000Z', { requestName: 'alpha', variant: { digest: DIGEST_1, name: 'concise' }, model: 'm1', provider: 'p1', status: 'success', tags: { team: 'core', run: '1' } }),
    record('run-b', '2026-06-11T10:00:00.000Z', { requestName: 'beta', variant: { digest: DIGEST_2 }, model: 'm1', provider: 'p2', status: 'provider_error', tags: { team: 'core' } }),
    record('run-c', '2026-06-12T10:00:00.000Z', { model: 'm2', status: 'success' }),
    record('run-d', '2026-06-13T10:00:00.000Z', { requestName: 'alpha', model: 'm2', provider: 'p1', status: 'success', tags: { team: 'core', run: '1' } }),
    record('run-e', '2026-06-14T10:00:00.000Z', { requestName: 'beta', variant: { digest: DIGEST_3, name: 'terse' }, model: 'm1', provider: 'p1', status: 'provider_error', tags: { team: 'ops' } }),
  ];
}

const ids = (runs: readonly Record_[]): string[] => runs.map((entry) => entry.runId);
const lines = (text: string): string[] => text.split('\n').filter((line) => line !== '');

async function filesUnder(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const name of await readdir(root).catch(() => [] as string[])) files.set(name, await readFile(join(root, name), 'utf8'));
  return files;
}

/** Append raw lines to the file the store wrote for the day, and return their 1-based line numbers. */
async function appendRaw(root: string, day: string, rawLines: readonly string[]): Promise<number[]> {
  const path = join(root, `${day}.jsonl`);
  const before = (await readFile(path, 'utf8').catch(() => '')).split('\n').length - 1;
  await appendFile(path, rawLines.map((line) => `${line}\n`).join(''));
  return rawLines.map((_line, index) => before + index + 1);
}

function envelope(captured: Captured): { status: string; errors: { code: string; phase: string; message: string }[] } {
  const parsed = JSON.parse(captured.stderr) as { status: string; errors: { code: string; phase: string; message: string }[] };
  assert.equal(parsed.errors.length, 1);
  return parsed;
}

// SDLC-TEST-CASE: WI-0034-10000000_TC-SELECT-FILTERS
test('WI-0034-10000000_TC-SELECT-FILTERS selectRuns applies every filter member, alone and together, newest first, limited', async () => {
  await withRoot(async (root) => {
    await seed(root, fixtureRecords());
    const store = storeOf(root);
    const select = async (filter?: RunFilterShape): Promise<string[]> => ids((await filterLibrary.selectRuns(store, filter)).runs);

    assert.deepEqual(await select(), ['run-e', 'run-d', 'run-c', 'run-b', 'run-a']);
    assert.deepEqual(await select({}), ['run-e', 'run-d', 'run-c', 'run-b', 'run-a']);
    assert.deepEqual(await select({ requestName: 'alpha' }), ['run-d', 'run-a']);
    assert.deepEqual(await select({ variant: DIGEST_1 }), ['run-a']);
    assert.deepEqual(await select({ variant: 'concise' }), ['run-a']);
    assert.deepEqual(await select({ variant: DIGEST_3 }), ['run-e']);
    assert.deepEqual(await select({ variant: 'terse' }), ['run-e']);
    assert.deepEqual(await select({ variant: DIGEST_2 }), ['run-b']);
    assert.deepEqual(await select({ model: 'm1' }), ['run-e', 'run-b', 'run-a']);
    assert.deepEqual(await select({ provider: 'p1' }), ['run-e', 'run-d', 'run-a']);
    assert.deepEqual(await select({ status: 'provider_error' }), ['run-e', 'run-b']);
    assert.deepEqual(await select({ status: 'success' }), ['run-d', 'run-c', 'run-a']);
    assert.deepEqual(await select({ tags: { team: 'core' } }), ['run-d', 'run-b', 'run-a']);
    assert.deepEqual(await select({ tags: { team: 'core', run: '1' } }), ['run-d', 'run-a']);
    assert.deepEqual(await select({ model: 'm1', status: 'provider_error' }), ['run-e', 'run-b']);
    assert.deepEqual(await select({ since: new Date('2026-06-12T10:00:00.000Z') }), ['run-e', 'run-d', 'run-c']);
    assert.deepEqual(await select({ until: new Date('2026-06-12T10:00:00.000Z') }), ['run-c', 'run-b', 'run-a']);
    assert.deepEqual(await select({ limit: 2 }), ['run-e', 'run-d']);
    assert.deepEqual(await select({ limit: 1, model: 'm1', provider: 'p2' }), ['run-b']);
    // A record without the member, or with a null one, is selected by no filter on it.
    assert.ok(!(await select({ requestName: 'beta' })).includes('run-c'));
    assert.ok(!(await select({ provider: 'p1' })).includes('run-c'));
    assert.deepEqual(await select({ variant: 'nothing' }), []);
    assert.deepEqual(await select({ tags: { team: 'nobody' } }), []);
    assert.deepEqual(await select({ tags: { missing: '' } }), []);
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-PARSE-TIME
test('WI-0034-10000000_TC-PARSE-TIME parseRunTime reads ISO timestamps and relative durations, and since/until are inclusive', async () => {
  const now = new Date('2026-06-15T12:00:00Z');
  const parse = (text: string): string | undefined => filterLibrary.parseRunTime(text, now)?.toISOString();
  assert.equal(parse('24h'), '2026-06-14T12:00:00.000Z');
  assert.equal(parse('7d'), '2026-06-08T12:00:00.000Z');
  assert.equal(parse('90m'), '2026-06-15T10:30:00.000Z');
  assert.equal(parse('30s'), '2026-06-15T11:59:30.000Z');
  assert.equal(parse('2w'), '2026-06-01T12:00:00.000Z');
  assert.equal(parse('2026-01-01T00:00:00Z'), '2026-01-01T00:00:00.000Z');
  assert.equal(parse('2026-01-01T02:00:00+02:00'), '2026-01-01T00:00:00.000Z');
  assert.equal(parse('2026-01-01T00:00:00'), '2026-01-01T00:00:00.000Z');
  assert.equal(parse('2026-01-01'), '2026-01-01T00:00:00.000Z');
  assert.equal(parse('2026-01-01T10:15:30.250Z'), '2026-01-01T10:15:30.250Z');
  for (const text of ['yesterday', '1x', '0h', '', '-1h', '1.5h', 'h', '2026-02-30', '2026-13-01', '2026-01-01T25:00:00Z', 'now']) {
    assert.equal(parse(text), undefined, `${JSON.stringify(text)} is not a time`);
  }

  await withRoot(async (root) => {
    await seed(root, fixtureRecords());
    const selection = await filterLibrary.selectRuns(storeOf(root), { since: new Date('2026-06-11T10:00:00.000Z'), until: new Date('2026-06-13T10:00:00.000Z') });
    assert.deepEqual(ids(selection.runs), ['run-d', 'run-c', 'run-b']);
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-SELECT-INVALID-LINES
test('WI-0034-10000000_TC-SELECT-INVALID-LINES selectRuns returns the invalid-line entries whatever the filter', async () => {
  await withRoot(async (root) => {
    await seed(root, fixtureRecords().slice(0, 3));
    const numbers = await appendRaw(root, '2026-06-11', ['this is not json', JSON.stringify({ runId: 'run-bad', schema: RUN_RECORD_ID })]);
    const store = storeOf(root);
    const direct: Record_[] = [];
    for await (const entry of store.iterate()) if ('invalid' in entry) direct.push(entry.invalid);
    assert.equal(direct.length, 2);
    assert.deepEqual(direct.map((entry) => entry.location), numbers.map((number) => `${join(root, '2026-06-11.jsonl')}:${number}`));

    const everything = await filterLibrary.selectRuns(store);
    assert.deepEqual(everything.invalid, direct);
    assert.deepEqual(ids(everything.runs), ['run-c', 'run-b', 'run-a']);
    const none = await filterLibrary.selectRuns(store, { model: 'no-such-model' });
    assert.deepEqual(none.invalid, direct);
    assert.deepEqual(none.runs, []);
    const limited = await filterLibrary.selectRuns(store, { limit: 1 });
    assert.deepEqual(limited.invalid, direct);
    assert.deepEqual(ids(limited.runs), ['run-c']);
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-LIST-FORMATS
test('WI-0034-10000000_TC-LIST-FORMATS llm runs prints the table and jsonl, newest first, and is not a chat continuation', async () => {
  await withRoot(async (root) => {
    const records = fixtureRecords().slice(0, 3);
    await seed(root, records);
    const newestFirst = [...records].reverse();

    const table = await run(['runs']);
    assert.equal(table.exitCode, 0);
    assert.equal(table.stderr, '');
    const tableLines = lines(table.stdout);
    assert.equal(tableLines.length, 4);
    assert.deepEqual(tableLines[0]!.split(/\s+/u), HEADER);
    const rows = tableLines.slice(1).map((line) => line.split(/\s+/u));
    assert.deepEqual(rows.map((row) => row.slice(0, 3)), newestFirst.map((entry) => [entry.runId, entry.startedAt, entry.status]));
    // run-c has no request name and no provider.
    assert.deepEqual(rows[0], ['run-c', '2026-06-12T10:00:00.000Z', 'success', '-', '-', 'm2', '12']);
    assert.deepEqual(rows[2], ['run-a', '2026-06-10T10:00:00.000Z', 'success', 'alpha', 'p1', 'm1', '12']);

    for (const args of [['runs', '--format=jsonl'], ['runs', '--format', 'jsonl']]) {
      const jsonl = await run(args);
      assert.equal(jsonl.exitCode, 0);
      assert.equal(jsonl.stderr, '');
      assert.deepEqual(lines(jsonl.stdout).map((line) => JSON.parse(line) as Record_), newestFirst);
    }

    const explicitTable = await run(['runs', '--format=table']);
    assert.equal(explicitTable.stdout, table.stdout);
  });
  await withRoot(async (root) => {
    await mkdir(root, { recursive: true });
    const empty = await run(['runs']);
    assert.deepEqual([empty.exitCode, empty.stderr], [0, '']);
    assert.deepEqual(lines(empty.stdout).map((line) => line.split(/\s+/u)), [HEADER]);
    const emptyJsonl = await run(['runs', '--format=jsonl']);
    assert.deepEqual([emptyJsonl.exitCode, emptyJsonl.stdout, emptyJsonl.stderr], [0, '', '']);
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-LIST-OPTIONS
test('WI-0034-10000000_TC-LIST-OPTIONS every llm runs option selects the same runs as selectRuns, and --option=value is accepted', async () => {
  await withRoot(async (root) => {
    const now = Date.now();
    const at = (offsetMs: number): string => new Date(now - offsetMs).toISOString();
    const hour = 60 * 60 * 1000;
    const day = 24 * hour;
    const records = [
      record('run-new', at(hour), { requestName: 'alpha', variant: { digest: DIGEST_1, name: 'concise' }, model: 'm1', provider: 'p1', status: 'success', tags: { team: 'core', run: '1' } }),
      record('run-mid', at(3 * day), { requestName: 'beta', variant: { digest: DIGEST_2 }, model: 'm1', provider: 'p2', status: 'provider_error', tags: { team: 'core' } }),
      record('run-old', at(10 * day), { requestName: 'alpha', model: 'm2', provider: 'p1', status: 'success', tags: { team: 'ops', run: '1' } }),
    ];
    await seed(root, records);
    const listed = async (...args: string[]): Promise<string[]> => {
      const result = await run(['runs', '--format=jsonl', ...args]);
      assert.equal(result.exitCode, 0, `${args.join(' ')}: ${result.stderr}`);
      assert.equal(result.stderr, '');
      return ids(lines(result.stdout).map((line) => JSON.parse(line) as Record_));
    };

    assert.deepEqual(await listed('--request', 'alpha'), ['run-new', 'run-old']);
    assert.deepEqual(await listed('--variant', DIGEST_1), ['run-new']);
    assert.deepEqual(await listed('--variant', 'concise'), ['run-new']);
    assert.deepEqual(await listed('--variant', DIGEST_2), ['run-mid']);
    assert.deepEqual(await listed('--model', 'm1'), ['run-new', 'run-mid']);
    assert.deepEqual(await listed('--provider', 'p1'), ['run-new', 'run-old']);
    assert.deepEqual(await listed('--status', 'provider_error'), ['run-mid']);
    assert.deepEqual(await listed('--tag', 'team=core', '--tag', 'run=1'), ['run-new']);
    assert.deepEqual(await listed('--tag', 'team=core'), ['run-new', 'run-mid']);
    assert.deepEqual(await listed('--since', '24h'), ['run-new']);
    assert.deepEqual(await listed('--since', '7d'), ['run-new', 'run-mid']);
    assert.deepEqual(await listed('--until', '24h'), ['run-mid', 'run-old']);
    assert.deepEqual(await listed('--until', '2h'), ['run-mid', 'run-old']);
    assert.deepEqual(await listed('--since', new Date(now - 5 * day).toISOString(), '--until', new Date(now - 2 * day).toISOString()), ['run-mid']);
    assert.deepEqual(await listed('--limit', '1'), ['run-new']);
    assert.deepEqual(await listed('--limit', '2'), ['run-new', 'run-mid']);
    assert.deepEqual(await listed('--model', 'm1', '--status', 'success'), ['run-new']);
    assert.deepEqual(await listed('--model=m2'), ['run-old']);
    assert.deepEqual(await listed('--tag=team=ops', '--limit=5', '--since=30d'), ['run-old']);
    assert.deepEqual(await listed('--model', 'nobody'), []);

    const same = await filterLibrary.selectRuns(storeOf(root), { model: 'm1', provider: 'p2' });
    assert.deepEqual(await listed('--model', 'm1', '--provider', 'p2'), ids(same.runs));
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-LIST-USAGE-ERRORS
test('WI-0034-10000000_TC-LIST-USAGE-ERRORS invalid llm runs and llm runs show arguments are usage errors', async () => {
  await withRoot(async (root) => {
    const invalid: readonly (readonly string[])[] = [
      ['runs', '--limit', '0'],
      ['runs', '--limit', 'abc'],
      ['runs', '--limit', '1.5'],
      ['runs', '--since', 'yesterday'],
      ['runs', '--until', '1x'],
      ['runs', '--format=csv'],
      ['runs', '--format=full'],
      ['runs', '--format=raw'],
      ['runs', '--tag', 'novalue'],
      ['runs', '--tag', '=x'],
      ['runs', '--bogus'],
      ['runs', '--debug'],
      ['runs', '--model'],
      ['runs', '--model', '--status', 'success'],
      ['runs', '--model='],
      ['runs', '--limit', '1', '--limit', '2'],
      ['runs', '--format=table', '--format=jsonl'],
      ['runs', 'extra'],
      ['runs', '--model', 'm1', 'extra'],
      ['runs', 'show'],
      ['runs', 'show', 'a', 'b'],
    ];
    for (const args of invalid) {
      const result = await run(args);
      const label = args.join(' ');
      assert.equal(result.exitCode, 2, label);
      assert.equal(result.stdout, '', label);
      const parsed = envelope(result);
      assert.equal(parsed.status, 'input_invalid', label);
      assert.equal(parsed.errors[0]!.code, 'REQUEST_INVALID', label);
      assert.equal(parsed.errors[0]!.phase, 'request', label);
      assert.match(parsed.errors[0]!.message, /^Usage: llm runs/u, label);
    }
    assert.equal(existsSync(root), false);
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-USAGE-REFUSALS
test('WI-0034-10000000_TC-USAGE-REFUSALS llm runs refuses a --since later than --until, a repeated --tag key and a dash-led run ID as usage errors', async () => {
  await withRoot(async (root) => {
    for (const args of [['runs', '--since', '2026-01-01', '--until', '2025-01-01'], ['runs', '--tag', 'a=1', '--tag', 'a=2'], ['runs', 'show', '--bogus']]) {
      const result = await run(args);
      const label = args.join(' ');
      assert.equal(result.exitCode, 2, label);
      assert.equal(result.stdout, '', label);
      const parsed = envelope(result);
      assert.deepEqual([parsed.status, parsed.errors[0]!.code, parsed.errors[0]!.phase], ['input_invalid', 'REQUEST_INVALID', 'request'], label);
      assert.match(parsed.errors[0]!.message, /^Usage: llm runs/u, label);
    }
    assert.equal(existsSync(root), false);
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-LIST-INVALID-LINES
test('WI-0034-10000000_TC-LIST-INVALID-LINES llm runs reports invalid store lines on stderr and exits 1 while listing the valid runs', async () => {
  await withRoot(async (root) => {
    await seed(root, fixtureRecords().slice(0, 3));
    const numbers = await appendRaw(root, '2026-06-11', ['this is not json', JSON.stringify({ runId: 'run-bad', schema: RUN_RECORD_ID })]);
    const file = join(root, '2026-06-11.jsonl');

    const table = await run(['runs']);
    assert.equal(table.exitCode, 1);
    assert.deepEqual(lines(table.stdout).slice(1).map((line) => line.split(/\s+/u)[0]), ['run-c', 'run-b', 'run-a']);
    assert.equal(lines(table.stderr).length, 2);
    for (const [index, number] of numbers.entries()) {
      assert.ok(lines(table.stderr)[index]!.includes(`${file}:${number}`), lines(table.stderr)[index]);
    }

    const jsonl = await run(['runs', '--format=jsonl']);
    assert.equal(jsonl.exitCode, 1);
    assert.deepEqual(ids(lines(jsonl.stdout).map((line) => JSON.parse(line) as Record_)), ['run-c', 'run-b', 'run-a']);
    for (const number of numbers) assert.ok(jsonl.stderr.includes(`${file}:${number}`));
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-SHOW
test('WI-0034-10000000_TC-SHOW llm runs show prints the stored record as JSON', async () => {
  await withRoot(async (root) => {
    const records = fixtureRecords().slice(0, 2);
    await seed(root, records);
    for (const stored of records) {
      const result = await run(['runs', 'show', stored.runId]);
      assert.equal(result.exitCode, 0);
      assert.equal(result.stderr, '');
      assert.deepEqual(JSON.parse(result.stdout), stored);
    }
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-SHOW-ERRORS
test('WI-0034-10000000_TC-SHOW-ERRORS llm runs show of an unknown or unreadable run ID exits 1 with the JSON error envelope', async () => {
  await withRoot(async (root) => {
    await seed(root, fixtureRecords().slice(0, 2));
    const [line] = await appendRaw(root, '2026-06-11', [JSON.stringify({ runId: 'run-bad', schema: RUN_RECORD_ID })]);

    const unknown = await run(['runs', 'show', 'run-unknown']);
    assert.equal(unknown.exitCode, 1);
    assert.equal(unknown.stdout, '');
    const missing = envelope(unknown);
    assert.deepEqual([missing.status, missing.errors[0]!.code, missing.errors[0]!.phase], ['input_invalid', 'REQUEST_INVALID', 'request']);
    assert.ok(missing.errors[0]!.message.includes('run-unknown'));

    const unreadable = await run(['runs', 'show', 'run-bad']);
    assert.equal(unreadable.exitCode, 1);
    assert.equal(unreadable.stdout, '');
    const broken = envelope(unreadable);
    assert.deepEqual([broken.status, broken.errors[0]!.code, broken.errors[0]!.phase], ['configuration_error', 'SOURCE_RESOLUTION_FAILED', 'source-resolution']);
    assert.ok(broken.errors[0]!.message.includes(join(root, '2026-06-11.jsonl')), broken.errors[0]!.message);
    assert.ok(broken.errors[0]!.message.includes(`line ${line}`), broken.errors[0]!.message);
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-READ-ONLY
test('WI-0034-10000000_TC-READ-ONLY llm runs and llm runs show never write to the store, whether the root exists or not', async () => {
  await withRoot(async (root, base) => {
    await seed(root, fixtureRecords());
    await appendRaw(root, '2026-06-11', ['this is not json']);
    const before = await filesUnder(root);
    assert.ok(before.size > 0);

    const everyOption = ['runs', '--request', 'alpha', '--variant', DIGEST_1, '--model', 'm1', '--provider', 'p1', '--status', 'success', '--tag', 'team=core', '--tag', 'run=1', '--since', '2026-01-01', '--until', '2027-01-01', '--limit', '5'];
    for (const args of [everyOption, ['runs'], ['runs', '--format=jsonl'], ['runs', 'show', 'run-a'], ['runs', 'show', 'run-unknown']]) {
      await run(args);
      assert.deepEqual(await filesUnder(root), before, args.join(' '));
    }
    assert.deepEqual(await readdir(base), ['runs']);
  });
  await withRoot(async (root, base) => {
    assert.equal(existsSync(root), false);
    const table = await run(['runs']);
    assert.deepEqual([table.exitCode, table.stderr], [0, '']);
    assert.deepEqual(lines(table.stdout).map((line) => line.split(/\s+/u)), [HEADER]);
    const jsonl = await run(['runs', '--format=jsonl']);
    assert.deepEqual([jsonl.exitCode, jsonl.stdout, jsonl.stderr], [0, '', '']);
    const show = await run(['runs', 'show', 'x']);
    assert.equal(show.exitCode, 1);
    assert.equal(show.stdout, '');
    assert.deepEqual([envelope(show).status, envelope(show).errors[0]!.code], ['input_invalid', 'REQUEST_INVALID']);
    assert.equal(existsSync(root), false);
    assert.deepEqual(await readdir(base), []);
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-STORE-SELECTION
test('WI-0034-10000000_TC-STORE-SELECTION the configured store is the one read, and an unresolvable store is a configuration error', async () => {
  await withRoot(async (root, base) => {
    const other = join(base, 'other');
    await seed(root, [record('run-one', '2026-06-10T10:00:00.000Z')]);
    await seed(other, [record('run-two', '2026-06-11T10:00:00.000Z')]);

    for (const [selected, expected, absent] of [[root, 'run-one', 'run-two'], [other, 'run-two', 'run-one']] as const) {
      process.env.LLM_RUN_STORE_ROOT = selected;
      const listed = await run(['runs', '--format=jsonl']);
      assert.deepEqual(ids(lines(listed.stdout).map((line) => JSON.parse(line) as Record_)), [expected]);
      assert.equal((await run(['runs', 'show', expected])).exitCode, 0);
      const unknown = await run(['runs', 'show', absent]);
      assert.equal(unknown.exitCode, 1);
      assert.equal(envelope(unknown).errors[0]!.code, 'REQUEST_INVALID');
    }

    process.env.LLM_RUN_STORE_ROOT = 'relative/runs';
    for (const args of [['runs'], ['runs', '--format=jsonl'], ['runs', 'show', 'run-one']]) {
      const result = await run(args);
      assert.equal(result.exitCode, 1, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
      const parsed = envelope(result);
      assert.deepEqual([parsed.status, parsed.errors[0]!.code, parsed.errors[0]!.phase], ['configuration_error', 'CONFIGURATION_INVALID', 'configuration']);
    }
  });
});

// SDLC-TEST-CASE: WI-0034-10000000_TC-HELP
test('WI-0034-10000000_TC-HELP llm runs -h documents the options without reading a store, and llm -h lists the commands', async () => {
  await withRoot(async () => {
    process.env.LLM_RUN_STORE_ROOT = 'relative/runs';
    for (const flag of ['-h', '--help']) {
      const result = await run(['runs', flag]);
      assert.equal(result.exitCode, 0, flag);
      assert.equal(result.stderr, '', flag);
      for (const text of ['llm runs show', '--request', '--variant', '--model', '--provider', '--status', '--tag', '--since', '--until', '--limit', '--format', '24h', '7d', 'table', 'jsonl']) {
        assert.ok(result.stdout.includes(text), `${flag}: ${text}`);
      }
    }
    const general = await run(['--help']);
    assert.equal(general.exitCode, 0);
    const usage = lines(general.stdout).map((line) => line.trimStart());
    assert.ok(usage.some((line) => line.startsWith('llm runs ') && !line.startsWith('llm runs show')));
    assert.ok(usage.some((line) => line.startsWith('llm runs show')));
    assert.ok(usage.some((line) => line.startsWith('llm req <request-name> [--parameters')));
    assert.ok(usage.some((line) => line.startsWith('llm summarize --path')));
    assert.ok(usage.some((line) => line.startsWith('llm <prompt>  # continue')));
  });
});
