import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeRuns, RUN_RECORD_SCHEMA, SIGNAL_SCHEMA, type RunRecord, type Signal } from '../src/index.js';

function record(runId: string): RunRecord {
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
    startedAt: '2026-06-20T10:00:00.000Z',
    durationMs: 12,
    usage: {},
    cost: { amount: null, currency: null, source: 'unknown' },
    status: 'success',
    schemaValid: null,
    errorCodes: [],
  };
}

function signal(runId: string, metric: string, value: number): Signal {
  return { schema: SIGNAL_SCHEMA, runId, metric, value, source: 'consumer', recordedAt: '2026-06-20T10:00:00.000Z' };
}

// SDLC-TEST-CASE: WI-0058-10000000_TC-LARGE-METRIC
test('WI-0058-10000000_TC-LARGE-METRIC summarizeRuns summarizes a metric with 200000 signals', () => {
  const runs = ['run-1', 'run-2', 'run-3', 'run-4'];
  const count = 200_000;
  // All above 0; the largest and the smallest value are the second and the second to last, so no part of the list has both.
  const large = Array.from({ length: count }, () => 50);
  large[1] = 150;
  large[count - 2] = 10;
  const signals = large.map((value, index) => signal(runs[index % 3]!, 'large.metric', value));
  signals.push(...[-3, -1, -7, -5].map((value) => signal('run-4', 'negative.metric', value)));

  const summary = summarizeRuns(runs.map(record), 'provider', signals);

  assert.equal(summary.groups.length, 1);
  assert.deepEqual(summary.groups[0]!.metrics, {
    'large.metric': { count, mean: (50 * (count - 2) + 150 + 10) / count, min: 10, max: 150, runShare: 0.75 },
    'negative.metric': { count: 4, mean: -4, min: -7, max: -1, runShare: 0.25 },
  });
});
