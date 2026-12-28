import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runRunsListCommand } from '../src/cli/runs-command.js';
import { runRunsSummaryCommand } from '../src/cli/runs-summary-command.js';
import { RUN_RECORD_SCHEMA, SIGNAL_SCHEMA, type RunRecord, type Signal } from '../src/index.js';
import type { RunStore } from '../src/run-store.js';

/** A count above what one function call can take as arguments. */
const MANY = 200_000;

const SUMMARY_HEADER = [
  'KEY', 'RUNS', 'FAILURES', 'FAILURE_RATE',
  'INPUT_SUM', 'INPUT_MEAN', 'OUTPUT_SUM', 'OUTPUT_MEAN', 'CACHE_READ_SUM', 'CACHE_READ_MEAN', 'CACHE_WRITE_SUM', 'CACHE_WRITE_MEAN',
  'COST', 'UNKNOWN_COST_RUNS', 'P50_MS', 'P90_MS', 'P99_MS', 'metrics',
];

function record(runId: string, startedAt: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    schema: RUN_RECORD_SCHEMA,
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

function signal(runId: string, value: number): Signal {
  return { schema: SIGNAL_SCHEMA, runId, metric: 'large.metric', value, source: 'consumer', recordedAt: '2026-06-20T10:00:00.000Z' };
}

/** FIX-STORE: a run store that yields the given records, in the given order, and signals, and takes no writes. */
function memoryStore(records: readonly RunRecord[], signals: ReadonlyMap<string, readonly Signal[]> = new Map()): RunStore {
  return {
    append: async () => { throw new Error('The test store takes no writes.'); },
    read: async (runId) => records.find((entry) => entry.runId === runId),
    async *iterate() {
      for (const entry of records) yield { record: entry };
    },
    readSignals: async (runId) => signals.get(runId) ?? [],
  };
}

interface Captured {
  stdout: string;
  stderr: string;
}

function capture(): Captured & { readonly write: (text: string) => void; readonly writeError: (text: string) => void } {
  const captured = {
    stdout: '',
    stderr: '',
    write: (text: string): void => { captured.stdout += text; },
    writeError: (text: string): void => { captured.stderr += text; },
  };
  return captured;
}

/** The line of a table: every cell but the last padded to the width of its column, two spaces between columns. */
function line(cells: readonly string[], widths: readonly number[]): string {
  return cells.map((value, index) => (index === cells.length - 1 ? value : value.padEnd(widths[index]!))).join('  ');
}

/** Compare a printed table with the expected lines one line at a time, so a failure does not print the whole table. */
function assertTable(actual: string, expected: readonly string[]): void {
  assert.ok(actual.endsWith('\n'), 'the table ends with a newline');
  const lines = actual.slice(0, -1).split('\n');
  assert.equal(lines.length, expected.length, 'the number of lines');
  const first = expected.findIndex((value, index) => lines[index] !== value);
  if (first !== -1) assert.equal(lines[first], expected[first], `line ${first + 1}`);
}

// SDLC-TEST-CASE: WI-0094-10000000_TC-SUMMARY-MANY-SIGNALS
test('WI-0094-10000000_TC-SUMMARY-MANY-SIGNALS llm runs summary summarizes a run with 200000 signals', async () => {
  const records = [
    record('run-large', '2026-06-20T10:00:00.000Z', { provider: 'anthropic' }),
    record('run-small', '2026-06-20T11:00:00.000Z', { provider: 'anthropic' }),
  ];
  // The smallest value is inside the large run, neither first nor last; the largest is on the small run.
  const large = Array.from({ length: MANY }, () => signal('run-large', 50));
  large[MANY / 2] = signal('run-large', 10);
  const small = [60, 150, 40].map((value) => signal('run-small', value));
  const output = capture();

  const exitCode = await runRunsSummaryCommand({
    summary: { by: 'provider', format: 'json' },
    store: memoryStore(records, new Map([['run-large', large], ['run-small', small]])),
    write: output.write,
    writeError: output.writeError,
  });

  assert.equal(output.stderr, '');
  assert.equal(exitCode, 0);
  const summary = JSON.parse(output.stdout) as { groups: { key: string; runs: number; metrics: unknown }[] };
  assert.equal(summary.groups.length, 1);
  assert.equal(summary.groups[0]!.key, 'anthropic');
  assert.equal(summary.groups[0]!.runs, 2);
  const sum = 50 * (MANY - 1) + 10 + 60 + 150 + 40;
  assert.deepEqual(summary.groups[0]!.metrics, {
    'large.metric': { count: MANY + 3, mean: sum / (MANY + 3), min: 10, max: 150, runShare: 1 },
  });
});

// SDLC-TEST-CASE: WI-0094-10000000_TC-SUMMARY-MANY-GROUPS
test('WI-0094-10000000_TC-SUMMARY-MANY-GROUPS llm runs summary prints the table of 200000 groups', async () => {
  // One request name, in the middle of the key order, is longer than every other cell of the KEY column.
  const longName = 'group-100000-with-a-suffix-longer-than-any-other';
  const names = Array.from({ length: MANY }, (_value, index) => `group-${String(index).padStart(6, '0')}`);
  names[100_000] = longName;
  // The store yields the runs against the key order, so the order of the rows is that of the groups.
  const records = names.map((requestName, index) => record(`run-${index}`, '2026-06-20T10:00:00.000Z', { requestName })).reverse();
  const output = capture();

  const exitCode = await runRunsSummaryCommand({
    summary: { by: 'request', format: 'table' },
    store: memoryStore(records),
    write: output.write,
    writeError: output.writeError,
  });

  assert.equal(output.stderr, '');
  assert.equal(exitCode, 0);
  // Every heading but KEY is wider than the cells below it.
  const widths = SUMMARY_HEADER.map((heading) => (heading === 'KEY' ? longName.length : heading.length));
  assertTable(output.stdout, [
    line(SUMMARY_HEADER, widths),
    ...names.map((name) => line([name, '1', '0', '0', '0', '-', '0', '-', '0', '-', '0', '-', '-', '1', '12', '12', '12', '-'], widths)),
  ]);
});

// SDLC-TEST-CASE: WI-0094-10000000_TC-LIST-MANY-RUNS
test('WI-0094-10000000_TC-LIST-MANY-RUNS llm runs prints the table of 200000 runs', async () => {
  // One run, neither the newest nor the oldest, has a REQUEST cell wider than every other one.
  const longName = 'a-request-name-longer-than-any-other';
  const first = Date.parse('2026-06-20T00:00:00.000Z');
  // Oldest first, so the newest-first order of the table is not the order of the store.
  const records = Array.from({ length: MANY }, (_value, index) => record(
    `run-${String(index).padStart(6, '0')}`,
    new Date(first + index * 1000).toISOString(),
    { requestName: index === 100_000 ? longName : 'short' },
  ));
  const output = capture();

  const exitCode = await runRunsListCommand({
    list: { format: 'table' },
    store: memoryStore(records),
    write: output.write,
    writeError: output.writeError,
  });

  assert.equal(output.stderr, '');
  assert.equal(exitCode, 0);
  const header = ['RUN_ID', 'STARTED_AT', 'STATUS', 'REQUEST', 'PROVIDER', 'MODEL', 'DURATION_MS'];
  // The widths of `run-000000`, a timestamp, `success`, the long request name and the headings PROVIDER and MODEL.
  const widths = [10, 24, 7, longName.length, 8, 5];
  assertTable(output.stdout, [
    line(header, widths),
    ...[...records].reverse().map((run) => line([run.runId, run.startedAt, 'success', run.requestName!, '-', '-', '12'], widths)),
  ]);
});
