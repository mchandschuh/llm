import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { runAgentSession } from '../src/agent.js';
import { main } from '../src/cli.js';
import { RunStoreFactory, selectRuns, type RunRecord, type RunStore } from '../src/index.js';
import type { LlmProvider, ProviderCompletionRequest, ProviderCompletionResponse, ToolCall, ToolInvoker } from '../src/types.js';
import { canonicalJson } from '../src/variant.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = resolve(repositoryRoot, 'tests/fixtures/fake-claude.mjs');
const V1 = 'https://schemas.handschuh.dev/llm/run-record/v1';
const V2 = 'https://schemas.handschuh.dev/llm/run-record/v2';
const V3 = 'https://schemas.handschuh.dev/llm/run-record/v3';
const V4 = 'https://schemas.handschuh.dev/llm/run-record/v4';
const AGENT_RUN = 'https://schemas.handschuh.dev/llm/agent-run/v1';
const RUN_EXPORT = 'https://schemas.handschuh.dev/llm/run-export/v1';

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, any>;

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface FakeResponse {
  readonly stdout: unknown;
  readonly exitCode?: number;
}

interface Reported {
  readonly input?: number;
  readonly output?: number;
  readonly cost?: number;
}

async function compiled(version: string): Promise<{ readonly schema: Json; readonly validate: ValidateFunction }> {
  const schema = JSON.parse(await readFile(join(repositoryRoot, `schemas/run-record/${version}/run-record.schema.json`), 'utf8')) as Json;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return { schema, validate: ajv.compile(schema) };
}

/** run-export/v1, compiled with the schemas it references. */
async function compiledExport(): Promise<ValidateFunction> {
  const schemaOf = async (path: string): Promise<Json> => JSON.parse(await readFile(join(repositoryRoot, `schemas/${path}.schema.json`), 'utf8')) as Json;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  for (const path of ['run-record/v1/run-record', 'run-record/v2/run-record', 'run-record/v3/run-record', 'run-record/v4/run-record', 'run-record/v5/run-record', 'signal/v1/signal']) ajv.addSchema(await schemaOf(path));
  return ajv.compile(await schemaOf('run-export/v1/run-export'));
}

/** FIX-FAKE-CLAUDE: a reply envelope of the claude CLI that reports the usage and the cost of its call. */
function envelopeOf(structuredOutput: unknown, reported: Reported): FakeResponse {
  return {
    stdout: {
      subtype: 'success',
      is_error: false,
      structured_output: structuredOutput,
      ...(reported.input === undefined && reported.output === undefined ? {} : { usage: { input_tokens: reported.input, output_tokens: reported.output } }),
      ...(reported.cost === undefined ? {} : { total_cost_usd: reported.cost }),
    },
  };
}

const toolReply = (reported: Reported, ...calls: readonly (readonly [string, string, Json])[]): FakeResponse => envelopeOf({
  decision: 'continue',
  toolCalls: calls.map(([id, name, args]) => ({ id, name, arguments: args })),
}, reported);

const finalReply = (text: string, reported: Reported = {}): FakeResponse => envelopeOf({ decision: 'stop', output: text }, reported);

const failingReply: FakeResponse = { stdout: { subtype: 'error_during_execution', is_error: true, result: 'the fake provider failed' }, exitCode: 1 };

/** FIX-FAKE-CLAUDE: replies come one per invocation, in order, and the last one repeats. */
async function withFake<T>(responses: readonly FakeResponse[], operation: () => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-child-fake-'));
  const responsesPath = join(root, 'responses.json');
  await writeFile(responsesPath, JSON.stringify(responses));
  const overrides = { LLM_CLAUDE_EXECUTABLE: FAKE, FAKE_CLAUDE_RESPONSES: responsesPath, FAKE_CLAUDE_LOG: join(root, 'invocations.jsonl') };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    return await operation();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * FIX-RUN-STORE: a temporary directory that holds a workspace and, as `root`, an empty run store root that
 * LLM_RUN_STORE_ROOT names, isolated from the user's HOME and configuration; everything is restored and removed afterwards.
 */
async function withStore<T>(operation: (root: string, base: string) => Promise<T>, storeRoot?: (base: string) => string): Promise<T> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'llm-child-')));
  const names = ['HOME', 'LLM_CONFIG', 'LLM_CHAT_ID', 'LLM_RUN_STORE', 'LLM_RUN_STORE_ROOT'];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    process.env.HOME = base;
    delete process.env.LLM_CONFIG;
    delete process.env.LLM_CHAT_ID;
    process.env.LLM_RUN_STORE = 'jsonl';
    const root = storeRoot === undefined ? join(base, 'runs') : storeRoot(base);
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

/** Run `llm` in `cwd` with the given arguments and capture what it prints. */
async function run(args: readonly string[], cwd: string): Promise<Captured> {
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

function storeOf(root: string): RunStore {
  return RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
}

/** Every valid record of the store at `root`, in the order the store yields them. */
async function recordsOf(root: string): Promise<Json[]> {
  const found: Json[] = [];
  for await (const entry of storeOf(root).iterate()) {
    assert.ok('record' in entry, `invalid store line: ${JSON.stringify(entry)}`);
    found.push(entry.record as unknown as Json);
  }
  return found;
}

/** The bytes of every file under `root`, by relative path. */
async function snapshot(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files.set(path.slice(root.length), await readFile(path, 'utf8'));
    }
  };
  await walk(root);
  return files;
}

const lines = (text: string): string[] => text.split('\n').filter((line) => line !== '');
const digestOf = (args: Json): string => createHash('sha256').update(canonicalJson(args), 'utf8').digest('hex');

/** The three-round run of the plan: a list and a read of a missing file, a read of an existing file, a final answer. */
const THREE_ROUNDS = {
  first: [['c1', 'list_directory', { path: '.' }], ['c2', 'read_file', { path: 'missing.txt' }]],
  second: [['c3', 'read_file', { path: 'notes.txt' }]],
} as const;

function threeRoundReplies(costs: readonly (number | undefined)[] = [0.25, 0.5, 0.125]): FakeResponse[] {
  return [
    toolReply({ input: 100, output: 10, cost: costs[0] }, ...THREE_ROUNDS.first),
    toolReply({ input: 200, output: 20, cost: costs[1] }, ...THREE_ROUNDS.second),
    finalReply('All done.', { input: 300, output: 30, cost: costs[2] }),
  ];
}

async function workspaceWithNotes(base: string): Promise<string> {
  const workspace = join(base, 'workspace');
  await mkdir(workspace);
  await writeFile(join(workspace, 'notes.txt'), 'the notes');
  return workspace;
}

/** Runs the three-round agent in a workspace and returns the printed document and the records of the store. */
async function threeRoundRun(root: string, base: string, costs?: readonly (number | undefined)[]): Promise<{ readonly printed: Json; readonly records: Json[] }> {
  const workspace = await workspaceWithNotes(base);
  let result: Captured | undefined;
  await withFake(threeRoundReplies(costs), async () => {
    result = await run(['agent', 'Look around.', '--workspace', workspace, '--format=full'], base);
  });
  assert.equal(result?.exitCode, 0, result?.stderr);
  return { printed: JSON.parse(result!.stdout) as Json, records: await recordsOf(root) };
}

/** The record of a round of an agent run, as WI-0049 stores it: a run-record/v4 child record. */
function roundRecord(runId: string, parentRunId: string, startedAt: string, overrides: Json = {}): Json {
  return {
    schema: V4,
    runId,
    parentRunId,
    tags: {},
    inputDigest: 'a'.repeat(64),
    provider: 'claude',
    model: 'm1',
    attempts: 1,
    failedAttempts: 0,
    correctionRetries: 0,
    toolRounds: 0,
    toolCalls: 0,
    stopReason: 'continue',
    startedAt,
    durationMs: 20,
    usage: { inputTokens: 1, outputTokens: 1 },
    cost: { amount: null, currency: null, source: 'unknown' },
    status: 'tool_calls_pending',
    schemaValid: null,
    errorCodes: [],
    toolCallDetails: [],
    ...overrides,
  };
}

function agentRecord(runId: string, startedAt: string): Json {
  const { schema: _schema, parentRunId: _parent, toolCallDetails: _details, ...rest } = roundRecord(runId, 'unused', startedAt, { stopReason: 'final_answer', status: 'success', toolRounds: 2, toolCalls: 3 });
  return { schema: V1, ...rest };
}

/** FIX-RUN-STORE: the records of two three-round agent runs, as an agent run leaves them, and one record of a `complete` call. */
async function seedTwoAgentRuns(root: string): Promise<void> {
  const store = storeOf(root);
  const records: Json[] = [];
  for (const [name, day] of [['first', 10], ['second', 11]] as const) {
    const start = (minute: number): string => `2026-06-${day}T10:0${minute}:00.000Z`;
    records.push(
      roundRecord(`${name}-round-1`, `${name}-agent`, start(1)),
      roundRecord(`${name}-round-2`, `${name}-agent`, start(2)),
      roundRecord(`${name}-round-3`, `${name}-agent`, start(3), { stopReason: 'stop', status: 'success' }),
      agentRecord(`${name}-agent`, start(0)),
    );
  }
  records.push({ ...agentRecord('plain-call', '2026-06-12T10:00:00.000Z'), stopReason: 'stop' });
  for (const entry of records) await store.append(entry as unknown as RunRecord);
}

function errorEnvelope(captured: Captured): { status: string; errors: { code: string; phase: string; message: string }[] } {
  return JSON.parse(captured.stderr) as { status: string; errors: { code: string; phase: string; message: string }[] };
}

/** FIX-INJECTED-AGENT: a provider that returns the given responses in order, the last one repeating, or throws an error. */
class ScriptedProvider implements LlmProvider {
  private index = 0;

  constructor(private readonly responses: readonly (ProviderCompletionResponse | Error)[]) {}

  async complete(_request: ProviderCompletionRequest): Promise<ProviderCompletionResponse> {
    const next = this.responses[Math.min(this.index++, this.responses.length - 1)]!;
    if (next instanceof Error) throw next;
    return next;
  }
}

const READ_TOOL = { name: 'read_file', description: 'Reads a file.', inputSchema: JSON.stringify({ type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false }) };

// ---------------------------------------------------------------------------------------------
// The tests.
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0049-10000000_TC-SCHEMA-V2
test('WI-0049-10000000_TC-SCHEMA-V2 run-record/v4 accepts its examples and tool-call entries and rejects content, malformed entries and unknown members; run-export/v1 accepts the v4 records, as envelopes and as llm runs export writes them after an agent run', async () => {
  const v1 = await compiled('v1');
  const v2 = await compiled('v2');
  const v4 = await compiled('v4');
  const entry = (overrides: Json = {}): Json => ({ name: 'read_file', argumentsDigest: 'ab'.repeat(32), outcome: 'ok', durationMs: 3, ...overrides });
  const record = (overrides: Json = {}): Json => roundRecord('round-1', 'agent-1', '2026-06-10T10:00:00.000Z', { toolCalls: 2, toolCallDetails: [entry(), entry({ name: 'list_directory', outcome: 'error' })], ...overrides });

  const examples = v4.schema.examples as Json[];
  assert.ok(examples.length > 0, 'run-record/v4 has examples');
  examples.forEach((example, index) => assert.equal(v4.validate(example), true, `example ${index}: ${JSON.stringify(v4.validate.errors)}`));
  assert.equal(v4.validate(record()), true, JSON.stringify(v4.validate.errors));

  const { usage: _usage, ...withoutUsage } = record();
  const rejected: [string, Json][] = [
    ['an entry with arguments', record({ toolCallDetails: [entry({ arguments: { path: 'a' } })] })],
    ['a digest of 63 characters', record({ toolCallDetails: [entry({ argumentsDigest: 'a'.repeat(63) })] })],
    ['an uppercase digest', record({ toolCallDetails: [entry({ argumentsDigest: 'A'.repeat(64) })] })],
    ['an outcome failed', record({ toolCallDetails: [entry({ outcome: 'failed' })] })],
    ['a negative entry duration', record({ toolCallDetails: [entry({ durationMs: -1 })] })],
    ['a record without usage', withoutUsage],
    ['a record with a member output', record({ output: 'text' })],
  ];
  for (const [label, document] of rejected) assert.equal(v4.validate(document), false, `run-record/v4 must reject ${label}`);
  assert.equal(rejected.length, 7);
  // run-record/v1 and run-record/v2 stay closed: they never admit toolCallDetails.
  assert.equal(v1.validate(record({ schema: V1 })), false, 'run-record/v1 must reject toolCallDetails');
  assert.equal(v2.validate(record({ schema: V2 })), false, 'run-record/v2 must reject toolCallDetails');
  const { toolCallDetails: _details, ...plain } = record({ schema: V1, toolCalls: 0 });
  assert.equal(v1.validate(plain), true, JSON.stringify(v1.validate.errors));

  const exportValidate = await compiledExport();
  assert.equal(exportValidate({ schema: RUN_EXPORT, kind: 'run', run: record() }), true, JSON.stringify(exportValidate.errors));
  await withStore(async (root, base) => {
    const { printed, records } = await threeRoundRun(root, base);
    const exported = await run(['runs', 'export'], base);
    assert.deepEqual([exported.exitCode, exported.stderr], [0, '']);
    const envelopes = lines(exported.stdout).map((line) => JSON.parse(line) as Json);
    assert.equal(envelopes.length, 4);
    for (const envelope of envelopes) assert.equal(exportValidate(envelope), true, JSON.stringify(exportValidate.errors));
    const byRunId = (first: Json, second: Json): number => String(first.runId).localeCompare(String(second.runId));
    const held = envelopes.map((envelope) => envelope.run as Json);
    assert.deepEqual([...held].sort(byRunId), [...records].sort(byRunId), 'the envelopes hold the records as stored');
    assert.deepEqual(held.filter((entry) => entry.schema === 'https://schemas.handschuh.dev/llm/run-record/v5').map((entry) => entry.runId), [printed.runId]);
    assert.deepEqual(held.filter((entry) => entry.schema === V4).map((entry) => entry.parentRunId), [printed.runId, printed.runId, printed.runId]);
  });
});

// SDLC-TEST-CASE: WI-0049-10000000_TC-STORE-V2
test('WI-0049-10000000_TC-STORE-V2 the jsonl store appends and reads v1, v2, v3 and v4 records and rejects or reports invalid v4 records', async () => {
  const versions = await Promise.all(['v1', 'v2', 'v3', 'v4'].map((version) => compiled(version)));
  await withStore(async (root) => {
    const store = storeOf(root);
    const appended = versions.map(({ schema }, index) => ({ ...(schema.examples as Json[])[0]!, runId: `stored-${index + 1}`, startedAt: `2026-06-1${index}T10:00:00.000Z` }) as Json);
    assert.deepEqual(appended.map((entry) => entry.schema), [V1, V2, V3, V4]);
    for (const entry of appended) await store.append(entry as unknown as RunRecord);
    for (const entry of appended) assert.deepEqual(await store.read(entry.runId), entry);
    assert.deepEqual((await recordsOf(root)).map((entry) => entry.runId).sort(), ['stored-1', 'stored-2', 'stored-3', 'stored-4']);

    const before = await snapshot(root);
    const invalid = { ...appended[3]!, runId: 'invalid-4', toolCallDetails: [{ name: 'read_file', argumentsDigest: 'ab'.repeat(32), outcome: 'failed', durationMs: 1 }] };
    await assert.rejects(store.append(invalid as unknown as RunRecord));
    assert.deepEqual(await snapshot(root), before);

    const file = join(root, '2026-06-13.jsonl');
    const existing = lines(await readFile(file, 'utf8')).length;
    const missing = { ...appended[3]!, runId: 'bad-line', toolCallDetails: [{ name: 'read_file', outcome: 'ok', durationMs: 1 }] };
    await appendFile(file, `${JSON.stringify(missing)}\n`);
    const entries: Json[] = [];
    for await (const entry of store.iterate()) entries.push(entry as unknown as Json);
    const reported = entries.filter((entry) => 'invalid' in entry).map((entry) => entry.invalid as Json);
    assert.equal(reported.length, 1);
    assert.equal(reported[0]!.file, file);
    assert.equal(reported[0]!.line, existing + 1);
    assert.equal(entries.filter((entry) => 'record' in entry).length, 4);
  });
});

// SDLC-TEST-CASE: WI-0049-10000000_TC-ROUND-RECORDS
test('WI-0049-10000000_TC-ROUND-RECORDS each round of llm agent appends exactly one v4 child record with its usage, stop reason and tool-call entries', async () => {
  const v4 = await compiled('v4');
  await withStore(async (root, base) => {
    const { printed, records } = await threeRoundRun(root, base);
    assert.equal(printed.schema, AGENT_RUN);
    assert.equal(records.length, 4);
    const rounds = records.filter((entry) => entry.parentRunId !== undefined);
    assert.equal(rounds.length, 3);
    for (const round of rounds) {
      assert.equal(v4.validate(round), true, JSON.stringify(v4.validate.errors));
      assert.equal(round.schema, V4);
      assert.equal(round.parentRunId, printed.runId);
    }
    assert.equal(new Set(rounds.map((round) => round.runId)).size, 3);
    assert.ok(rounds.every((round) => round.runId !== printed.runId));
    for (let index = 1; index < rounds.length; index += 1) assert.ok(Date.parse(rounds[index - 1]!.startedAt) < Date.parse(rounds[index]!.startedAt), 'startedAt ascends in round order');
    assert.deepEqual(rounds.map((round) => round.stopReason), ['continue', 'continue', 'stop']);
    assert.deepEqual(rounds.map((round) => round.usage), [{ inputTokens: 100, outputTokens: 10 }, { inputTokens: 200, outputTokens: 20 }, { inputTokens: 300, outputTokens: 30 }]);
    assert.deepEqual(rounds.map((round) => round.cost), [0.25, 0.5, 0.125].map((amount) => ({ amount, currency: 'USD', source: 'reported' })));
    assert.deepEqual(rounds.map((round) => (round.toolCallDetails as Json[]).map((detail) => detail.name)), [['list_directory', 'read_file'], ['read_file'], []]);
    assert.deepEqual(rounds.map((round) => (round.toolCallDetails as Json[]).map((detail) => detail.outcome)), [['ok', 'error'], ['ok'], []]);
    const arguments_ = [THREE_ROUNDS.first.map((call) => call[2]), THREE_ROUNDS.second.map((call) => call[2]), []];
    rounds.forEach((round, index) => assert.deepEqual((round.toolCallDetails as Json[]).map((detail) => detail.argumentsDigest), arguments_[index]!.map(digestOf)));
    assert.deepEqual(rounds.map((round) => round.toolCalls), [2, 1, 0]);
    assert.equal(rounds.reduce((sum, round) => sum + (round.toolCalls as number), 0), printed.toolCalls);
  });
});

// SDLC-TEST-CASE: WI-0049-10000000_TC-ROUND-DURATION-AND-FAILURE
test('WI-0049-10000000_TC-ROUND-DURATION-AND-FAILURE a round lasts until its last tool call ends, and a failed completion round is still recorded', async () => {
  await withStore(async (root) => {
    const slow: ToolInvoker = { invoke: async () => { await new Promise((done) => setTimeout(done, 60)); return { text: 'ok' }; } };
    const call: ToolCall = { id: 'c1', name: 'read_file', arguments: { path: 'a.txt' } };
    const provider = new ScriptedProvider([
      { content: null, toolCalls: [[call]], decision: 'continue' },
      { content: 'finished', toolCalls: [], decision: 'stop' },
    ]);
    const outcome = await runAgentSession({ task: 'Read.', history: [{ role: 'user', content: 'Read.' }], tools: [READ_TOOL], invoker: slow, provider, runStore: storeOf(root), settings: { provider: 'fake', model: 'test/model' } });
    assert.equal(outcome.run.stopReason, 'final_answer', JSON.stringify(outcome.run.errors));
    const rounds = (await recordsOf(root)).filter((entry) => entry.parentRunId === outcome.run.runId);
    assert.equal(rounds.length, 2);
    const toolRound = rounds.find((entry) => (entry.toolCallDetails as Json[]).length === 1)!;
    const detail = (toolRound.toolCallDetails as Json[])[0]!;
    assert.ok(detail.durationMs >= 50, `the tool call lasted ${detail.durationMs} ms`);
    assert.ok(toolRound.durationMs >= detail.durationMs, `the round lasted ${toolRound.durationMs} ms`);
  });
  await withStore(async (root) => {
    const failing = new ScriptedProvider([new Error('the provider is down')]);
    const outcome = await runAgentSession({ task: 'Read.', history: [{ role: 'user', content: 'Read.' }], tools: [READ_TOOL], invoker: { invoke: async () => ({}) }, provider: failing, runStore: storeOf(root), settings: { provider: 'fake', model: 'test/model' } });
    assert.equal(outcome.run.stopReason, 'error');
    const records = await recordsOf(root);
    const rounds = records.filter((entry) => entry.parentRunId !== undefined);
    assert.equal(rounds.length, 1);
    assert.equal(rounds[0]!.parentRunId, outcome.run.runId);
    assert.equal(rounds[0]!.status, 'attempts_exhausted');
    assert.deepEqual(rounds[0]!.toolCallDetails, []);
    assert.equal(rounds[0]!.toolCalls, 0);
    assert.equal(records.length, 2);
  });
});

// SDLC-TEST-CASE: WI-0049-10000000_TC-NO-CONTENT
test('WI-0049-10000000_TC-NO-CONTENT round records hold argument digests and never tool arguments, results or file content', async () => {
  const markerA = 'MARKER-A-written-content-7f3a91';
  const markerB = 'MARKER-B-file-content-c20d58';
  await withStore(async (root, base) => {
    const workspace = join(base, 'workspace');
    await mkdir(workspace);
    await writeFile(join(workspace, 'secret.txt'), markerB);
    const replies = [
      toolReply({ input: 5, output: 5, cost: 0.1 }, ['w1', 'write_file', { path: 'out.txt', content: markerA }]),
      toolReply({ input: 5, output: 5, cost: 0.1 }, ['r1', 'read_file', { path: 'secret.txt' }]),
      finalReply('Finished.', { input: 5, output: 5, cost: 0.1 }),
    ];
    await withFake(replies, async () => {
      const result = await run(['agent', 'Write and read.', '--workspace', workspace, '--tools', 'read,write,list', '--format=full'], base);
      assert.equal(result.exitCode, 0, result.stderr);
    });
    const files = await snapshot(root);
    assert.ok(files.size > 0, 'the store holds records');
    for (const [path, content] of files) {
      assert.equal(content.includes(markerA), false, `${path} holds the written content`);
      assert.equal(content.includes(markerB), false, `${path} holds the read file's content`);
    }
    const details = (await recordsOf(root)).flatMap((entry) => (entry.toolCallDetails ?? []) as Json[]);
    assert.deepEqual(details.map((detail) => detail.name), ['write_file', 'read_file']);
    for (const detail of details) assert.match(detail.argumentsDigest, /^[0-9a-f]{64}$/u);
  });
});

// SDLC-TEST-CASE: WI-0049-10000000_TC-AGENT-RECORD-SUMS
test('WI-0049-10000000_TC-AGENT-RECORD-SUMS the agent run appends one v1 record under its printed runId with the summed usage and cost', async () => {
  const v5 = await compiled('v5');
  await withStore(async (root, base) => {
    const { printed, records } = await threeRoundRun(root, base);
    const own = records.filter((entry) => entry.runId === printed.runId);
    assert.equal(own.length, 1);
    const [agent] = own;
    assert.equal(v5.validate(agent), true, JSON.stringify(v5.validate.errors));
    assert.equal(agent!.schema, 'https://schemas.handschuh.dev/llm/run-record/v5');
    assert.equal('parentRunId' in agent!, false);
    const rounds = records.filter((entry) => entry.parentRunId === printed.runId);
    assert.equal(rounds.length, 3);
    const sum = (key: string): number => rounds.reduce((total, round) => total + round.usage[key], 0);
    assert.deepEqual(agent!.usage, { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens') });
    assert.deepEqual(agent!.usage, { inputTokens: 600, outputTokens: 60 });
    assert.deepEqual(agent!.cost, { source: 'reported', amount: 0.875, currency: 'USD' });
    assert.equal(agent!.status, 'success');
    assert.equal(agent!.stopReason, 'final_answer');
    assert.equal(agent!.toolCalls, 3);
    assert.equal(agent!.toolRounds, 2);
    assert.equal(agent!.attempts, 3);
    assert.equal(records.at(-1)!.runId, printed.runId, 'the agent record follows the records of its rounds');
  });
});

// SDLC-TEST-CASE: WI-0049-10000000_TC-AGENT-RECORD-OUTCOMES
test('WI-0049-10000000_TC-AGENT-RECORD-OUTCOMES the agent record reports an unknown cost, the round limit and a failed run', async () => {
  await withStore(async (root, base) => {
    const unknown = await threeRoundRun(root, base, [0.25, undefined, 0.125]);
    const agent = unknown.records.find((entry) => entry.runId === unknown.printed.runId)!;
    assert.deepEqual(agent.cost, { amount: null, currency: null, source: 'unknown' });
    assert.deepEqual(agent.usage, { inputTokens: 600, outputTokens: 60 });
  });
  await withStore(async (root, base) => {
    const workspace = await workspaceWithNotes(base);
    await withFake([toolReply({ input: 1, output: 1, cost: 0.01 }, ['c1', 'list_directory', { path: '.' }])], async () => {
      const result = await run(['agent', 'Never finish.', '--workspace', workspace, '--max-rounds', '2', '--format=full'], base);
      assert.notEqual(result.exitCode, 0);
      const printed = JSON.parse(result.stderr) as Json;
      assert.equal(printed.stopReason, 'max_rounds');
      const agent = (await recordsOf(root)).find((entry) => entry.runId === printed.runId)!;
      assert.equal(agent.status, 'tool_rounds_exhausted');
      assert.equal(agent.stopReason, 'max_rounds');
      assert.equal(agent.toolCalls, printed.toolCalls);
      assert.equal(agent.toolCalls, 2);
    });
  });
  await withStore(async (root, base) => {
    await withFake([failingReply], async () => {
      const result = await run(['agent', 'Fail.', '--format=full'], base);
      assert.notEqual(result.exitCode, 0);
      assert.equal(result.stdout, '');
      const printed = JSON.parse(result.stderr) as Json;
      assert.equal(printed.stopReason, 'error');
      const records = await recordsOf(root);
      const agent = records.find((entry) => entry.runId === printed.runId)!;
      assert.equal(agent.status, 'attempts_exhausted');
      assert.equal(agent.stopReason, 'error');
      assert.ok(printed.errors.length > 0);
      assert.deepEqual(agent.errorCodes, printed.errors.map((error: Json) => error.code));
      assert.equal(records.filter((entry) => entry.parentRunId === printed.runId).length, 1);
    });
  });
});

// SDLC-TEST-CASE: WI-0049-10000000_TC-SHOW-CHILDREN
test('WI-0049-10000000_TC-SHOW-CHILDREN llm runs show prints a run and its child runs as JSON lines', async () => {
  await withStore(async (root, base) => {
    await seedTwoAgentRuns(root);
    const stored = await Promise.all(['first-agent', 'first-round-1', 'first-round-2', 'first-round-3'].map((runId) => storeOf(root).read(runId)));

    const shown = await run(['runs', 'show', 'first-agent'], base);
    assert.equal(shown.exitCode, 0);
    assert.equal(shown.stderr, '');
    const printed = lines(shown.stdout).map((line) => JSON.parse(line) as Json);
    assert.deepEqual(printed.map((entry) => entry.runId), ['first-agent', 'first-round-1', 'first-round-2', 'first-round-3']);
    assert.deepEqual(printed, stored);
    assert.equal(shown.stdout.split('\n').length, 5, 'four lines, each ended by a newline');

    const single = await run(['runs', 'show', 'first-round-2'], base);
    assert.equal(single.exitCode, 0);
    assert.deepEqual(lines(single.stdout).map((line) => JSON.parse(line) as Json), [stored[2]]);

    const unknown = await run(['runs', 'show', 'run-unknown'], base);
    assert.equal(unknown.exitCode, 1);
    assert.equal(unknown.stdout, '');
    assert.equal(errorEnvelope(unknown).status, 'input_invalid');
  });
});

// SDLC-TEST-CASE: WI-0049-10000000_TC-PARENT-FILTER
test('WI-0049-10000000_TC-PARENT-FILTER llm runs --parent and selectRuns parentRunId select exactly the child runs of a run', async () => {
  await withStore(async (root, base) => {
    await seedTwoAgentRuns(root);
    const newestFirst = ['first-round-3', 'first-round-2', 'first-round-1'];
    for (const args of [['runs', '--parent', 'first-agent', '--format=jsonl'], ['runs', '--parent=first-agent', '--format=jsonl']]) {
      const result = await run(args, base);
      assert.equal(result.exitCode, 0, result.stderr);
      assert.deepEqual(lines(result.stdout).map((line) => (JSON.parse(line) as Json).runId), newestFirst, args.join(' '));
    }
    const withStatus = await run(['runs', '--parent', 'first-agent', '--status', 'success', '--format=jsonl'], base);
    assert.equal(withStatus.exitCode, 0);
    assert.deepEqual(lines(withStatus.stdout).map((line) => (JSON.parse(line) as Json).runId), ['first-round-3']);
    const ofRound = await run(['runs', '--parent', 'first-round-1', '--format=jsonl'], base);
    assert.equal(ofRound.exitCode, 0);
    assert.equal(ofRound.stdout, '');
    const selection = await selectRuns(storeOf(root), { parentRunId: 'first-agent' });
    assert.deepEqual(selection.runs.map((entry) => entry.runId), newestFirst);
  });
});

// SDLC-TEST-CASE: WI-0049-10000000_TC-PARENT-USAGE-ERRORS
test('WI-0049-10000000_TC-PARENT-USAGE-ERRORS --parent without a value or given twice is a usage error', async () => {
  await withStore(async (_root, base) => {
    for (const args of [['runs', '--parent'], ['runs', '--parent', 'a', '--parent', 'b']]) {
      const result = await run(args, base);
      assert.equal(result.exitCode, 2, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
      const parsed = errorEnvelope(result);
      assert.equal(parsed.status, 'input_invalid');
      assert.equal(parsed.errors[0]!.code, 'REQUEST_INVALID');
    }
  });
});

// SDLC-TEST-CASE: WI-0049-10000000_TC-HELP
test('WI-0049-10000000_TC-HELP llm runs -h documents --parent', async () => {
  await withStore(async (_root, base) => {
    const result = await run(['runs', '-h'], base);
    assert.equal(result.exitCode, 0);
    assert.ok(result.stdout.includes('--parent'), result.stdout);
  });
});

// SDLC-TEST-CASE: WI-0049-10000000_TC-AGENT-OUTPUT-UNCHANGED
test('WI-0049-10000000_TC-AGENT-OUTPUT-UNCHANGED llm agent output and exit status survive a failing run store, and other calls keep v1 records', async () => {
  const answer = 'The answer is 42.';
  for (const [label, storeRoot] of [['a store root that is a file', (base: string) => join(base, 'store-file')], ['a relative store root', () => 'relative/runs']] as const) {
    await withStore(async (_root, base) => {
      await writeFile(join(base, 'store-file'), 'not a directory');
      await withFake([finalReply(answer, { input: 1, output: 1, cost: 0.01 })], async () => {
        const raw = await run(['agent', 'Answer.'], base);
        assert.equal(raw.exitCode, 0, `${label}: ${raw.stderr}`);
        assert.equal(raw.stdout, answer, label);
        assert.equal(raw.stderr, '', label);
        const full = await run(['agent', 'Answer.', '--format=full'], base);
        assert.equal(full.exitCode, 0, `${label}: ${full.stderr}`);
        assert.equal(full.stderr, '', label);
        const printed = JSON.parse(full.stdout) as Json;
        assert.equal(printed.schema, AGENT_RUN);
        assert.equal(printed.stopReason, 'final_answer');
        assert.equal(printed.output, answer);
        assert.deepEqual(Object.keys(printed).sort(), ['errors', 'output', 'rounds', 'runId', 'schema', 'stopReason', 'toolCalls']);
      });
    }, storeRoot);
  }
  await withStore(async (root, base) => {
    await withFake([{ stdout: { subtype: 'success', is_error: false, result: 'hello', usage: { input_tokens: 3, output_tokens: 2 }, total_cost_usd: 0.01 } }], async () => {
      const result = await run(['-p', 'Say hello.'], base);
      assert.equal(result.exitCode, 0, result.stderr);
    });
    const records = await recordsOf(root);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.schema, V1);
    assert.equal('parentRunId' in records[0]!, false);
    assert.equal('toolCallDetails' in records[0]!, false);
  });
});
