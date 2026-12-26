import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import type { RunRecord, RunSummaryGroup } from '../src/index.js';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = resolve(repositoryRoot, 'tests/fixtures/fake-claude.mjs');

type Json = Record<string, unknown>;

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
  const base = await mkdtemp(join(tmpdir(), 'llm-summary-partial-'));
  const names = ['HOME', 'LLM_CONFIG', 'LLM_CHAT_ID', 'LLM_RUN_STORE', 'LLM_RUN_STORE_ROOT', 'LLM_CLAUDE_EXECUTABLE', 'FAKE_CLAUDE_RESPONSES', 'FAKE_CLAUDE_LOG'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    const workspace = join(base, 'workspace');
    await mkdir(workspace);
    const responses = join(base, 'responses.json');
    await writeFile(responses, JSON.stringify([
      listReply('c1', 100, 10, 0.125),
      listReply('c2', 200, 20, 0.25),
      reply({ decision: 'stop', output: 'All done.' }, 300, 30, 0.5),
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

/** The `llm runs summary` section of docs/quality-signals.md, from its heading to the next one, with whitespace collapsed. */
async function summarySection(): Promise<string> {
  const document = await readFile(join(repositoryRoot, 'docs/quality-signals.md'), 'utf8');
  const heading = '### Summarizing runs: `llm runs summary`';
  const start = document.indexOf(heading);
  assert.notEqual(start, -1, `docs/quality-signals.md has no heading ${heading}`);
  const end = document.indexOf('\n### ', start + heading.length);
  return document.slice(start, end === -1 ? document.length : end).replace(/\s+/gu, ' ');
}

// SDLC-TEST-CASE: WI-0077-10000000_TC-PARTIAL-SELECTION
test('WI-0077-10000000_TC-PARTIAL-SELECTION llm runs summary --status success counts only the last round of an agent run, as documented', async () => {
  await withAgentFixture(async (base, workspace) => {
    const agent = await run(['agent', 'Look around.', '--workspace', workspace], base);
    assert.equal(agent.exitCode, 0, agent.stderr);

    const summary = await run(['runs', 'summary', '--by', 'provider', '--status', 'success', '--format=json'], base);
    assert.deepEqual([summary.exitCode, summary.stderr], [0, '']);
    const { groups } = JSON.parse(summary.stdout) as { groups: RunSummaryGroup[] };
    assert.equal(groups.length, 1);
    const group = groups[0]!;
    // The last round and the agent run's own record; the two earlier rounds have status tool_calls_pending.
    assert.equal(group.runs, 2);
    assert.deepEqual([group.tokens.input.sum, group.tokens.output.sum], [300, 30]);
    assert.deepEqual(group.cost, { sums: { USD: 0.5 }, unknownRuns: 0 });

    const section = await summarySection();
    assert.ok(section.includes('llm runs summary --by provider --status success'), 'the section does not give --status success as the example');
  });
});

// SDLC-TEST-CASE: WI-0077-10000000_TC-WHOLE-SPEND
test('WI-0077-10000000_TC-WHOLE-SPEND the documented listing gives the whole spend of a successful agent run', async () => {
  await withAgentFixture(async (base, workspace) => {
    const agent = await run(['agent', 'Look around.', '--workspace', workspace], base);
    assert.equal(agent.exitCode, 0, agent.stderr);

    const listing = await run(['runs', '--status', 'success', '--format=jsonl'], base);
    assert.deepEqual([listing.exitCode, listing.stderr], [0, '']);
    const records = listing.stdout.trimEnd().split('\n').map((line) => JSON.parse(line) as RunRecord);
    const aggregates = records.filter((record) => record.aggregatesChildRuns === true);
    assert.equal(aggregates.length, 1);
    const whole = aggregates[0]!;
    assert.deepEqual([whole.usage.inputTokens, whole.usage.outputTokens], [600, 60]);
    assert.deepEqual(whole.cost, { amount: 0.875, currency: 'USD', source: 'reported' });

    const section = await summarySection();
    assert.ok(section.includes('llm runs --status success --format=jsonl'), 'the section does not name the listing command');
  });
});
