import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { completeRequest, recordSignal, RunStoreFactory, selectRuns, summarizeRuns } from '../dist/index.js';
import { createScriptedProvider } from '../dist/testing.js';

const sample = 'consumer-measurement';
const feature = 'consumer-measurement-loop';
const requestName = 'answer';
const metric = 'consumer.accepted';
const tags = { experiment: 'consumer-sample' };
const requestsDirectory = join(dirname(fileURLToPath(import.meta.url)), 'consumer-requests');

// The runs and signals go to a run store of this sample's own, removed at the end, so a standalone run
// writes nothing to the run store a user has configured.
const rootDirectory = await mkdtemp(join(tmpdir(), 'llm-consumer-measurement-'));

try {
  const runStore = RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory });
  const answers = [
    { model: 'scripted/model-a', content: 'Paris.', value: 1 },
    { model: 'scripted/model-b', content: 'It might be Lyon.', value: 0 },
  ];
  const provider = createScriptedProvider(answers.map(({ model, content }) => ({
    content,
    model,
    usage: { inputTokens: 20, outputTokens: 4 },
    cost: { amount: 0.001, currency: 'USD' },
  })));

  // 1. Run the request under two variants (two models) with a tag that names the experiment; each call returns its run ID.
  // 2. Record the consumer's own quality signal for each run ID.
  const recorded = [];
  for (const { model, value } of answers) {
    const result = await completeRequest({ requestName, requestsDirectory, provider, runStore, tags, settings: { model } });
    await recordSignal({ runId: result.runId, metric, value }, { runStore });
    recorded.push({ runId: result.runId, value });
  }

  // 3. Select the runs by their tag, read their signals and summarize them by variant.
  const { runs: records } = await selectRuns(runStore, { tags });
  const signals = [];
  for (const record of records) signals.push(...await runStore.readSignals(record.runId));
  const summary = summarizeRuns(records, 'variant', signals);

  const runs = recorded.map(({ runId, value }) => ({ runId, variantDigest: records.find((record) => record.runId === runId)?.variant?.digest, value }));
  const ok = records.length === 2
    && summary.by === 'variant'
    && summary.groups.length === 2
    && runs.every(({ variantDigest, value }) => {
      const group = summary.groups.find((candidate) => candidate.key === variantDigest);
      return group !== undefined && group.runs === 1 && group.metrics[metric]?.count === 1 && group.metrics[metric]?.mean === value;
    });
  process.stdout.write(`${JSON.stringify({ sample, ok, feature, assertions: { requestName, runs, summary } })}\n`);
  if (!ok) process.exitCode = 1;
} catch (error) {
  process.stdout.write(`${JSON.stringify({ sample, ok: false, feature, assertions: { error: String(error) } })}\n`);
  process.exitCode = 1;
} finally {
  await rm(rootDirectory, { recursive: true, force: true });
}
