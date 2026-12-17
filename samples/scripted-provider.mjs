import { complete } from '../dist/index.js';
import { createScriptedProvider } from '../dist/testing.js';

const sample = 'scripted-provider';

// A run store of its own, so a standalone run writes no run record under the home directory.
const records = [];
const runStore = {
  async append(record) { records.push(record); },
  async read(runId) { return records.find((record) => record.runId === runId); },
  async *iterate() { for (const record of records) yield { record }; },
};

try {
  const provider = createScriptedProvider([
    { content: 'first answer', usage: { inputTokens: 12, outputTokens: 3 }, cost: { amount: 0.5, currency: 'USD' }, model: 'scripted/model' },
    { content: 'second answer', usage: { inputTokens: 8, outputTokens: 2 }, cost: { amount: 0.25, currency: 'USD' }, model: 'scripted/model' },
  ]);
  const request = {
    schema: 'https://schemas.handschuh.dev/llm/request/v1',
    task: 'Say hello.',
    systemPrompt: 'Answer briefly.',
  };
  const first = await complete(request, { provider, runStore });
  const second = await complete(request, { provider, runStore });
  const ok = first.status === 'success'
    && first.output?.value === 'first answer'
    && first.model === 'scripted/model'
    && first.usage.inputTokens === 12
    && first.cost.amount === 0.5
    && second.output?.value === 'second answer'
    && first.runId !== second.runId
    && provider.requests.length === 2
    && records.length === 2
    && records[0].runId === first.runId;
  process.stdout.write(`${JSON.stringify({ sample, ok, feature: 'scripted-provider', assertions: { firstValue: first.output?.value, secondValue: second.output?.value, model: first.model, cost: first.cost, requests: provider.requests.length, records: records.length } })}\n`);
  if (!ok) process.exitCode = 1;
} catch (error) {
  process.stdout.write(`${JSON.stringify({ sample, ok: false, feature: 'scripted-provider', assertions: { error: String(error) } })}\n`);
  process.exitCode = 1;
}
