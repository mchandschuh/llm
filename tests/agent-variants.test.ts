// Output schemas, variants and the variant digest of named agents (WI-0072). Every case is provider-free: `runAgent`
// with scripted providers (llm/testing) and an in-memory run store, and `main` with the fake claude CLI and temporary
// stores, all inside temporary directories that are also HOME.
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { AGENT_USAGE } from '../src/cli/arguments.js';
import { main } from '../src/cli.js';
// Looked up at call time, so the file also loads against a source that has none of the new options yet.
import * as library from '../src/index.js';
import type { RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import { RunStoreFactory } from '../src/run-store.js';
import { createScriptedProvider, type ScriptedProvider, type ScriptedResponse } from '../src/testing.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = resolve(repositoryRoot, 'tests/fixtures/fake-claude.mjs');
const VARIANTS_PATH = 'schemas/agent-variants/v1/agent-variants.schema.json';
const VARIANTS_ID = 'https://schemas.handschuh.dev/llm/agent-variants/v1';
const HEX_64 = /^[0-9a-f]{64}$/u;

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, any>;

const runAgent = (options: Json): Promise<library.RunAgentResult> => library.runAgent(options as unknown as library.RunAgentOptions);

/** FIX-RECORDING-STORE: an in-memory run store that keeps every appended record and signal. */
class RecordingStore implements RunStore {
  readonly records: Json[] = [];
  readonly signals: Json[] = [];

  async append(record: RunRecord): Promise<void> {
    this.records.push(structuredClone(record) as unknown as Json);
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((record) => record.runId === runId) as RunRecord | undefined;
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    for (const record of this.records) yield { record: record as RunRecord };
  }

  async appendSignal(signal: any): Promise<void> {
    this.signals.push(structuredClone(signal) as Json);
  }
}

/** FIX-WORKSPACE and FIX-AGENT-DIRECTORY: the temporary places of one test. */
interface Places {
  readonly base: string;
  readonly current: string;
  readonly agents: string;
  readonly runs: string;
  readonly workspace: string;
  readonly commands: string;
}

async function withEnvironment<T>(values: Readonly<Record<string, string | undefined>>, operation: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const apply = (entries: Readonly<Record<string, string | undefined>>): void => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(values);
  try {
    return await operation();
  } finally {
    apply(previous);
  }
}

/** Temporary places with HOME, the configuration and every store inside them, removed afterwards. */
async function withPlaces<T>(operation: (places: Places) => Promise<T>): Promise<T> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'llm-agent-variants-')));
  const places: Places = {
    base,
    current: join(base, 'current'),
    agents: join(base, 'agents'),
    runs: join(base, 'runs'),
    workspace: join(base, 'workspace'),
    commands: join(base, 'commands'),
  };
  const configuration = join(base, 'configuration');
  try {
    for (const directory of [places.current, places.agents, places.workspace, places.commands, configuration]) await mkdir(directory);
    await writeFile(join(places.workspace, 'notes.txt'), 'The notes of the workspace.\n');
    await writeFile(join(configuration, 'config.json'), JSON.stringify({ agentDirectories: [places.agents] }));
    return await withEnvironment({
      HOME: base,
      LLM_CONFIG: configuration,
      LLM_RUN_STORE: 'jsonl',
      LLM_RUN_STORE_ROOT: places.runs,
      LLM_CHAT_SESSION_STORE: 'tempFile',
      LLM_CHAT_SESSION_ROOT: join(base, 'sessions'),
      LLM_CHAT_ID: undefined,
    }, () => operation(places));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

interface DefinitionOptions {
  readonly description?: string;
  readonly tools?: readonly string[];
  readonly allow?: readonly string[];
  readonly maxRounds?: number;
  readonly extra?: readonly string[];
}

function definitionText(prompt: string, options: DefinitionOptions = {}): string {
  return [
    '---',
    `description: ${options.description ?? 'An agent for the tests.'}`,
    `tools: [${(options.tools ?? ['read', 'list']).join(', ')}]`,
    `allowCommands: [${(options.allow ?? []).map((entry) => JSON.stringify(entry)).join(', ')}]`,
    `maxRounds: ${options.maxRounds ?? 5}`,
    ...(options.extra ?? []),
    '---',
    '',
    prompt,
    '',
  ].join('\n');
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['findings'],
  properties: { findings: { type: 'array', items: { type: 'string' } } },
} as const;

const ANSWER = '{"findings":["the notes are short"]}';

const variantsFile = (variants: Json, options: { readonly defaultName?: string; readonly policy?: Json } = {}): Json => ({
  schema: VARIANTS_ID,
  default: options.defaultName ?? Object.keys(variants)[0],
  variants,
  policy: options.policy ?? { type: 'fixed' },
});

/** Writes the files of `<agents>/<name>/`, replacing what was there; an object is written as JSON. */
async function defineAgent(places: Places, name: string, files: Readonly<Record<string, string | object>>): Promise<void> {
  const directory = join(places.agents, name);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });
  for (const [file, content] of Object.entries(files)) await writeFile(join(directory, file), typeof content === 'string' ? content : JSON.stringify(content));
}

/** An executable of the fixture that a `run_command` call can name. */
async function command(places: Places, name: string): Promise<string> {
  const path = join(places.commands, name);
  await writeFile(path, '#!/bin/sh\nexit 0\n');
  await chmod(path, 0o755);
  return path;
}

const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: args });
const calls = (...batch: readonly ReturnType<typeof toolCall>[]): ScriptedResponse => ({ decision: 'continue', toolCalls: [batch] });
const answer = (content: string): ScriptedResponse => ({ content });
const readCall = calls(toolCall('c1', 'read_file', { path: 'notes.txt' }));

/** Answers every request with a `run_command` call of the executable. */
function alwaysRuns(executable: string): ScriptedProvider {
  let count = 0;
  return createScriptedProvider(() => calls(toolCall(`r${count += 1}`, 'run_command', { argv: [executable] })));
}

const systemMessages = (request: ScriptedProvider['requests'][number]): (string | null)[] => request.messages.filter((message) => message.role === 'system').map((message) => message.content);
const offered = (request: ScriptedProvider['requests'][number]): string[] => (request.toolOptions?.tools ?? []).map((tool) => tool.name).sort();
const roundsOf = (records: readonly Json[]): Json[] => records.filter((record) => record.parentRunId !== undefined);
const ownOf = (records: readonly Json[]): Json => {
  const own = records.filter((record) => record.parentRunId === undefined);
  assert.equal(own.length, 1, 'the run has one record of its own');
  return own[0]!;
};
const outcomes = (record: Json): string[] => (record.toolCallDetails as { outcome: string }[]).map((detail) => detail.outcome);

async function compiled(path: string): Promise<{ readonly schema: Json; readonly validate: ValidateFunction }> {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const schema = JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Json;
  return { schema, validate: ajv.compile(schema) };
}

async function assertRecordsValid(records: readonly Json[]): Promise<void> {
  const validators = new Map<string, ValidateFunction>();
  for (const version of ['v4', 'v5']) validators.set(`https://schemas.handschuh.dev/llm/run-record/${version}`, (await compiled(`schemas/run-record/${version}/run-record.schema.json`)).validate);
  for (const record of records) {
    const validate = validators.get(record.schema as string);
    assert.ok(validate, `a record of run-record/v4 or v5: ${JSON.stringify(record)}`);
    assert.equal(validate(record), true, JSON.stringify(validate.errors));
  }
}

/** The one `variant` every record of a run has. */
function variantOf(records: readonly Json[], label: string): Json {
  assert.ok(records.length > 0, `${label}: the run has records`);
  const [first] = records;
  assert.ok(first!.variant, `${label}: a record has a variant`);
  for (const record of records) assert.deepEqual(record.variant, first!.variant, `${label}: every record has the same variant`);
  assert.match(first!.variant.digest, HEX_64, label);
  return first!.variant as Json;
}

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `llm` in the current directory of the places and capture what it prints. */
async function run(args: readonly string[], places: Places): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
  const originalDirectory = process.cwd();
  process.chdir(places.current);
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  console.log = (...values: unknown[]) => { stdout += `${values.join(' ')}\n`; };
  try {
    return { exitCode: await main(args), stdout, stderr };
  } finally {
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
    console.log = originalLog;
    process.chdir(originalDirectory);
  }
}

interface Invocation {
  readonly argv: readonly string[];
  readonly stdin: string;
}

const success = (structuredOutput: unknown) => ({ stdout: { subtype: 'success', is_error: false, structured_output: structuredOutput } });
const toolReply = (name: string, args: Record<string, unknown>) => success({ decision: 'continue', toolCalls: [{ id: 'c1', name, arguments: args }] });
const finalReply = (output: unknown) => success({ decision: 'stop', output });

/** FIX-FAKE-CLAUDE: replies come one per invocation, in order, and the last one repeats. */
async function withFake<T>(responses: readonly unknown[], operation: (invocations: () => Promise<Invocation[]>) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-agent-variants-fake-'));
  const log = join(root, 'invocations.jsonl');
  const responsesPath = join(root, 'responses.json');
  try {
    await writeFile(responsesPath, JSON.stringify(responses));
    return await withEnvironment({ LLM_CLAUDE_EXECUTABLE: FAKE, FAKE_CLAUDE_RESPONSES: responsesPath, FAKE_CLAUDE_LOG: log }, () => operation(async () => {
      try {
        return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Invocation);
      } catch {
        return [];
      }
    }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function flagValue(invocation: Invocation, flag: string): string | undefined {
  const index = invocation.argv.indexOf(flag);
  return index === -1 ? undefined : invocation.argv[index + 1];
}

function offeredByClaude(invocation: Invocation): string[] {
  const listed = /<tools><!\[CDATA\[(.*?)\]\]><\/tools>/su.exec(invocation.stdin);
  assert.ok(listed, 'the request lists its tools on stdin');
  return (JSON.parse(listed[1]!) as { name: string }[]).map((tool) => tool.name).sort();
}

/** The records of the temporary run store, in the order the store yields them. */
async function storedRecords(places: Places): Promise<Json[]> {
  const records: Json[] = [];
  for await (const entry of RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: places.runs }).iterate()) {
    assert.ok('record' in entry, `a valid record: ${JSON.stringify(entry)}`);
    records.push(entry.record as unknown as Json);
  }
  return records;
}

/** The records appended to the temporary run store since `before` was read. */
async function newRecords(places: Places, before: readonly Json[]): Promise<Json[]> {
  const known = new Set(before.map((record) => record.runId));
  return (await storedRecords(places)).filter((record) => !known.has(record.runId));
}

// ---------------------------------------------------------------------------------------------
// WI-0072_REQ_001: the output schema.
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0072-10000000_TC-SCHEMA-VALID
test('WI-0072-10000000_TC-SCHEMA-VALID a tool-using agent with an output schema returns an answer that validates', async () => {
  await withPlaces(async (places) => {
    await defineAgent(places, 'critic', { 'agent.md': definitionText('You find problems.'), 'agent.outputSchema.json': OUTPUT_SCHEMA });
    const inline = { systemPrompt: 'You find problems.', tools: ['read', 'list'], allowCommands: [], maxRounds: 5, outputSchema: OUTPUT_SCHEMA };
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    const satisfies = ajv.compile(OUTPUT_SCHEMA);
    for (const agent of ['critic', inline]) {
      const label = typeof agent === 'string' ? 'named' : 'inline';
      const provider = createScriptedProvider([readCall, answer(ANSWER)]);
      const store = new RecordingStore();
      const { run: result } = await runAgent({ agent, prompt: 'Read the notes.', workspace: places.workspace, provider, runStore: store });

      assert.equal(result.stopReason, 'final_answer', `${label}: ${JSON.stringify(result.errors)}`);
      assert.deepEqual(result.errors, [], label);
      assert.equal(result.rounds, 2, label);
      assert.equal(result.output, ANSWER, label);
      assert.equal(satisfies(JSON.parse(result.output!)), true, label);
      assert.equal(provider.requests.length, 2, label);
      for (const request of provider.requests) assert.deepEqual(request.outputSchema, OUTPUT_SCHEMA, label);

      const rounds = roundsOf(store.records);
      const own = ownOf(store.records);
      assert.equal(rounds.length, 2, label);
      assert.equal(rounds[0]!.schemaValid, null, label);
      assert.equal(rounds[1]!.schemaValid, true, label);
      assert.equal(own.schemaValid, true, label);
      assert.deepEqual(store.signals.map((signal) => [signal.runId, signal.metric, signal.value]), [
        [rounds[1]!.runId, 'llm.schema_valid', 1],
        [own.runId, 'llm.schema_valid', 1],
      ], label);
    }
  });
});

// SDLC-TEST-CASE: WI-0072-10000000_TC-SCHEMA-INVALID
test('WI-0072-10000000_TC-SCHEMA-INVALID an invalid final answer is a typed failure and is not sent back', async () => {
  await withPlaces(async (places) => {
    await defineAgent(places, 'critic', { 'agent.md': definitionText('You find problems.'), 'agent.outputSchema.json': OUTPUT_SCHEMA });
    const cases = [
      { text: '{"findings":[1]}', code: 'OUTPUT_SCHEMA_VALIDATION_FAILED' },
      { text: 'The notes are short.', code: 'OUTPUT_JSON_INVALID' },
    ];
    for (const { text, code } of cases) {
      const provider = createScriptedProvider([readCall, answer(text)]);
      const store = new RecordingStore();
      const { run: result } = await runAgent({ agent: 'critic', prompt: 'Read the notes.', workspace: places.workspace, provider, runStore: store });

      assert.equal(result.stopReason, 'error', code);
      assert.equal(result.output, null, code);
      assert.deepEqual(result.errors.map((error) => error.code), [code]);
      assert.equal(result.rounds, 1, code);
      assert.equal(provider.requests.length, 2, code);
      const rounds = roundsOf(store.records);
      const own = ownOf(store.records);
      assert.equal(rounds.length, 2, code);
      for (const record of [rounds[1]!, own]) {
        assert.equal(record.status, 'output_invalid', code);
        assert.equal(record.schemaValid, false, code);
        assert.deepEqual(record.errorCodes, [code]);
        const signals = store.signals.filter((signal) => signal.runId === record.runId);
        assert.deepEqual(signals.map((signal) => [signal.metric, signal.value]), [['llm.schema_valid', 0]], code);
      }
      assert.equal(store.signals.length, 2, code);
    }

    await withFake([finalReply({ findings: [1] })], async (invocations) => {
      const result = await run(['agent', '--agent', 'critic', '--workspace', places.workspace, 'Read the notes.'], places);
      assert.equal(result.exitCode, 1, result.stderr);
      assert.equal(result.stdout, '');
      const printed = JSON.parse(result.stderr) as Json;
      const { validate } = await compiled('schemas/agent-run/v1/agent-run.schema.json');
      assert.equal(validate(printed), true, JSON.stringify(validate.errors));
      assert.equal(printed.stopReason, 'error');
      assert.deepEqual(printed.errors.map((error: Json) => error.code), ['OUTPUT_SCHEMA_VALIDATION_FAILED']);
      assert.equal((await invocations()).length, 1, 'the invalid answer is not sent back');
    });
  });
});

// SDLC-TEST-CASE: WI-0072-10000000_TC-SCHEMA-UNUSABLE
test('WI-0072-10000000_TC-SCHEMA-UNUSABLE an unusable output schema stops the run before any provider call', async () => {
  await withPlaces(async (places) => {
    for (const content of ['{ not json', '{ "type": 5 }']) {
      await defineAgent(places, 'critic', { 'agent.md': definitionText('You find problems.'), 'agent.outputSchema.json': content });
      const provider = createScriptedProvider([answer(ANSWER)]);
      const store = new RecordingStore();
      await assert.rejects(
        runAgent({ agent: 'critic', prompt: 'Read the notes.', workspace: places.workspace, provider, runStore: store }),
        (error: unknown) => error instanceof library.LlmFailure && error.code === 'CONFIGURATION_INVALID',
        content,
      );
      assert.deepEqual(provider.requests, [], content);
      assert.deepEqual(store.records, [], content);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0072_REQ_002: variants and their selection.
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0072-10000000_TC-VARIANT-MEMBERS
test('WI-0072-10000000_TC-VARIANT-MEMBERS a variant replaces each value it has and keeps each value it leaves out', async () => {
  await withPlaces(async (places) => {
    const x = await command(places, 'x');
    const y = await command(places, 'y');
    await defineAgent(places, 'tuned', {
      'agent.md': definitionText('SYSTEM-BASE', { tools: ['run', 'read'], allow: [x], maxRounds: 3, extra: ['provider: provider-base', 'model: model-base', 'thinking: low'] }),
      'v.md': '\nSYSTEM-V\n\n',
      'agent.variants.json': variantsFile({
        empty: {},
        v: { systemPromptFile: 'v.md', tools: ['run', 'list'], allowCommands: [y], maxRounds: 2, provider: 'provider-v', model: 'model-v', thinking: 'medium' },
      }),
    });
    const expected = [
      { variant: 'v', executable: y, system: 'SYSTEM-V', tools: ['list_directory', 'run_command'], provider: 'provider-v', model: 'model-v', thinking: 'medium', maxRounds: 2 },
      { variant: 'empty', executable: x, system: 'SYSTEM-BASE', tools: ['read_file', 'run_command'], provider: 'provider-base', model: 'model-base', thinking: 'low', maxRounds: 3 },
    ];
    for (const each of expected) {
      const provider = alwaysRuns(each.executable);
      const store = new RecordingStore();
      const { run: result } = await runAgent({ agent: 'tuned', variant: each.variant, prompt: 'Run it.', workspace: places.workspace, provider, runStore: store });

      assert.equal(result.stopReason, 'max_rounds', `${each.variant}: ${JSON.stringify(result.errors)}`);
      assert.equal(provider.requests.length, each.maxRounds, each.variant);
      for (const request of provider.requests) {
        assert.deepEqual(systemMessages(request), [each.system], each.variant);
        assert.deepEqual(offered(request), each.tools, each.variant);
        assert.deepEqual([request.provider, request.model, request.thinking], [each.provider, each.model, each.thinking], each.variant);
      }
      const rounds = roundsOf(store.records);
      assert.equal(rounds.length, each.maxRounds, each.variant);
      for (const record of rounds) assert.deepEqual(outcomes(record), ['ok'], each.variant);
    }
  });
});

// SDLC-TEST-CASE: WI-0072-10000000_TC-OPTIONS-OVER-VARIANT
test('WI-0072-10000000_TC-OPTIONS-OVER-VARIANT the options of the call win over the variant', async () => {
  await withPlaces(async (places) => {
    const x = await command(places, 'x');
    const y = await command(places, 'y');
    const z = await command(places, 'z');
    await defineAgent(places, 'tuned', {
      'agent.md': definitionText('SYSTEM-BASE', { tools: ['read'], allow: [x], maxRounds: 4, extra: ['provider: claude', 'model: model-base', 'thinking: low'] }),
      'v.md': 'SYSTEM-V',
      'agent.variants.json': variantsFile({
        empty: {},
        v: { systemPromptFile: 'v.md', tools: ['run', 'list'], allowCommands: [y], maxRounds: 3, model: 'model-of-v', thinking: 'medium' },
      }),
    });

    const provider = alwaysRuns(z);
    const store = new RecordingStore();
    const { run: result } = await runAgent({
      agent: 'tuned', variant: 'v', prompt: 'Run it.', workspace: places.workspace, provider, runStore: store,
      tools: ['run', 'write'], allowCommands: [z], maxRounds: 2, settings: { provider: 'provider-option', model: 'model-option', thinking: 'high' },
    });
    assert.equal(result.stopReason, 'max_rounds', JSON.stringify(result.errors));
    assert.equal(provider.requests.length, 2);
    for (const request of provider.requests) {
      assert.deepEqual(offered(request), ['run_command', 'write_file']);
      assert.deepEqual([request.provider, request.model, request.thinking], ['provider-option', 'model-option', 'high']);
      assert.deepEqual(systemMessages(request), ['SYSTEM-V']);
    }
    for (const record of roundsOf(store.records)) assert.deepEqual(outcomes(record), ['ok']);

    const system = join(places.current, 'system.md');
    await writeFile(system, 'SYSTEM-OF-THE-OPTION');
    await withFake([toolReply('run_command', { argv: [z] })], async (invocations) => {
      const printed = await run(['agent', '--agent', 'tuned', '--variant', 'v', '--tools', 'run,write', '--allow-command', z, '--max-rounds', '2', '--system', system, '--workspace', places.workspace, 'Run it.'], places);
      assert.equal(printed.exitCode, 1, printed.stderr);
      assert.equal(JSON.parse(printed.stderr).stopReason, 'max_rounds');
      const calls = await invocations();
      assert.equal(calls.length, 2);
      for (const call of calls) {
        assert.equal(flagValue(call, '--system-prompt'), 'SYSTEM-OF-THE-OPTION');
        assert.deepEqual(offeredByClaude(call), ['run_command', 'write_file']);
        assert.equal(flagValue(call, '--model'), 'model-of-v');
      }
      const rounds = roundsOf(await storedRecords(places));
      assert.equal(rounds.length, 2);
      for (const record of rounds) assert.deepEqual(outcomes(record), ['ok']);
    });
  });
});

// SDLC-TEST-CASE: WI-0072-10000000_TC-VARIANT-SELECTION
test('WI-0072-10000000_TC-VARIANT-SELECTION the policy selects the variant, and an explicit choice wins over it', async () => {
  await withPlaces(async (places) => {
    const variants = { base: { model: 'model-base' }, weighted: { model: 'model-weighted' }, other: { model: 'model-other' } };
    const split = { type: 'split', weights: { base: 0, weighted: 1, other: 0 } };
    const expected = [
      { policy: { type: 'fixed' }, choice: undefined, name: 'base', selection: 'fixed' },
      { policy: split, choice: undefined, name: 'weighted', selection: 'split' },
      { policy: split, choice: 'other', name: 'other', selection: 'explicit' },
    ];
    for (const each of expected) {
      await defineAgent(places, 'chooser', { 'agent.md': definitionText('Choose.'), 'agent.variants.json': variantsFile(variants, { policy: each.policy }) });
      const provider = createScriptedProvider([answer('Done.')]);
      const store = new RecordingStore();
      const { run: result } = await runAgent({ agent: 'chooser', prompt: 'Go.', workspace: places.workspace, provider, runStore: store, ...(each.choice === undefined ? {} : { variant: each.choice }) });

      assert.equal(result.stopReason, 'final_answer', JSON.stringify(result.errors));
      assert.deepEqual(provider.requests.map((request) => request.model), [`model-${each.name}`]);
      assert.equal(store.records.length, 2);
      const variant = variantOf(store.records, each.selection);
      assert.deepEqual([variant.name, variant.selection], [each.name, each.selection]);
    }
  });
});

// SDLC-TEST-CASE: WI-0072-10000000_TC-VARIANT-REFUSED
test('WI-0072-10000000_TC-VARIANT-REFUSED an unknown variant and an invalid variants file stop the run before any provider call', async () => {
  await withPlaces(async (places) => {
    const agent = definitionText('Refuse.');
    const variants = { alpha: {}, beta: {} };
    await defineAgent(places, 'declared', { 'agent.md': agent, 'agent.variants.json': variantsFile(variants) });
    await defineAgent(places, 'plain', { 'agent.md': agent });
    await defineAgent(places, 'extra', { 'agent.md': agent, 'agent.variants.json': { ...variantsFile(variants), extra: true } });
    await defineAgent(places, 'wrong-default', { 'agent.md': agent, 'agent.variants.json': variantsFile(variants, { defaultName: 'gamma' }) });
    await defineAgent(places, 'wrong-weight', { 'agent.md': agent, 'agent.variants.json': variantsFile(variants, { policy: { type: 'split', weights: { alpha: 1, gamma: 1 } } }) });
    await defineAgent(places, 'no-weight', { 'agent.md': agent, 'agent.variants.json': variantsFile(variants, { policy: { type: 'split', weights: { alpha: 0, beta: 0 } } }) });
    await defineAgent(places, 'no-file', { 'agent.md': agent, 'agent.variants.json': variantsFile({ alpha: { systemPromptFile: 'absent.md' } }) });
    const inline = { systemPrompt: 'Refuse.', tools: ['read'], allowCommands: [], maxRounds: 2 };

    const cases: readonly { readonly label: string; readonly options: Json; readonly names?: readonly string[] }[] = [
      { label: 'an undeclared variant', options: { agent: 'declared', variant: 'gamma' }, names: ['alpha', 'beta'] },
      { label: 'a variant for an agent without variants', options: { agent: 'plain', variant: 'alpha' } },
      { label: 'a variant for an inline definition', options: { agent: inline, variant: 'alpha' } },
      { label: 'a file that does not satisfy the schema', options: { agent: 'extra' } },
      { label: 'a default that is not declared', options: { agent: 'wrong-default' } },
      { label: 'a weight that is not declared', options: { agent: 'wrong-weight' } },
      { label: 'weights that are all 0', options: { agent: 'no-weight' } },
      { label: 'a prompt file that does not exist', options: { agent: 'no-file' } },
    ];
    for (const each of cases) {
      const provider = createScriptedProvider([answer('Done.')]);
      const store = new RecordingStore();
      await assert.rejects(
        runAgent({ ...each.options, prompt: 'Go.', workspace: places.workspace, provider, runStore: store }),
        (error: unknown) => {
          assert.ok(error instanceof library.LlmFailure, `${each.label}: ${String(error)}`);
          assert.equal(error.code, 'CONFIGURATION_INVALID', each.label);
          for (const name of each.names ?? []) assert.ok(error.message.includes(name), `${each.label}: ${error.message}`);
          return true;
        },
        each.label,
      );
      assert.deepEqual(provider.requests, [], each.label);
      assert.deepEqual(store.records, [], each.label);
    }
  });
});

// SDLC-TEST-CASE: WI-0072-10000000_TC-VARIANT-COMMAND
test('WI-0072-10000000_TC-VARIANT-COMMAND llm agent takes --variant with --agent and documents it', async () => {
  await withPlaces(async (places) => {
    await defineAgent(places, 'chooser', {
      'agent.md': definitionText('Choose.'),
      'agent.variants.json': variantsFile(
        { base: { model: 'model-base' }, weighted: { model: 'model-weighted' }, other: { model: 'model-other' } },
        { policy: { type: 'split', weights: { base: 0, weighted: 1, other: 0 } } },
      ),
    });
    await withFake([finalReply('done')], async (invocations) => {
      const recorded = async (args: readonly string[], name: string, selection: string): Promise<void> => {
        const before = await storedRecords(places);
        const result = await run(args, places);
        assert.equal(result.exitCode, 0, result.stderr);
        assert.equal(flagValue((await invocations()).at(-1)!, '--model'), `model-${name}`);
        const records = await newRecords(places, before);
        assert.equal(records.length, 2);
        const variant = variantOf(records, name);
        assert.deepEqual([variant.name, variant.selection], [name, selection]);
      };
      await recorded(['agent', '--agent', 'chooser', '--variant', 'other', 'Go.'], 'other', 'explicit');
      await recorded(['agent', '--agent', 'chooser', 'Go.'], 'weighted', 'split');
      const made = (await invocations()).length;

      const undeclared = await run(['agent', '--agent', 'chooser', '--variant', 'gamma', 'Go.'], places);
      assert.equal(undeclared.exitCode, 1, undeclared.stderr);
      assert.equal(undeclared.stdout, '');
      assert.equal(JSON.parse(undeclared.stderr).status, 'configuration_error');

      for (const args of [
        ['agent', '--agent', 'chooser', 'Go.', '--variant'],
        ['agent', '--variant', 'other', 'Go.'],
        ['agent', '--continue', '--variant', 'other', 'Go.'],
      ]) {
        const result = await run(args, places);
        assert.equal(result.exitCode, 2, `${args.join(' ')}: ${result.stderr}`);
        assert.equal(result.stdout, '', args.join(' '));
        const message = JSON.parse(result.stderr).errors[0].message as string;
        assert.ok(message.startsWith(`Usage: ${AGENT_USAGE}: `), message);
        assert.ok(message.slice(`Usage: ${AGENT_USAGE}: `.length).includes('--variant'), `${args.join(' ')}: ${message}`);
      }
      assert.equal((await invocations()).length, made, 'no failing command made a provider call');

      const help = await run(['agent', '-h'], places);
      assert.equal(help.exitCode, 0, help.stderr);
      const lines = help.stdout.split('\n');
      assert.ok(lines[0]!.includes('[--variant <variant>]'), lines[0]);
      assert.ok(lines.some((line) => line.trimStart().startsWith('--variant')), help.stdout);
    });
  });
});

// SDLC-TEST-CASE: WI-0072-10000000_TC-VARIANTS-SCHEMA
test('WI-0072-10000000_TC-VARIANTS-SCHEMA agent-variants/v1 is a closed schema whose examples validate', async () => {
  const { schema, validate } = await compiled(VARIANTS_PATH);
  assert.equal(schema.$id, VARIANTS_ID);
  assert.ok((schema.examples as unknown[]).length > 0, 'the schema has an example');
  for (const example of schema.examples as unknown[]) assert.equal(validate(example), true, JSON.stringify(validate.errors));

  const valid = variantsFile({ base: { tools: ['read'], systemPromptFile: 'base.md' } });
  assert.equal(validate(valid), true, JSON.stringify(validate.errors));
  const { policy, ...withoutPolicy } = valid;
  assert.ok(policy);
  for (const [label, document] of [
    ['without policy', withoutPolicy],
    ['with a member it does not define', { ...valid, extra: true }],
    ['with a variant member it does not define', { ...valid, variants: { base: { outputSchemaFile: 'other.json' } } }],
    ['with a tool name outside the five', { ...valid, variants: { base: { tools: ['shell'] } } }],
    ['with a prompt file in another directory', { ...valid, variants: { base: { systemPromptFile: '../base.md' } } }],
  ] as const) {
    assert.equal(validate(document), false, label);
  }
});

// ---------------------------------------------------------------------------------------------
// WI-0072_REQ_003 and WI-0072_REQ_004: the variant and its digest on the records.
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0072-10000000_TC-DIGEST-ON-RECORDS
test('WI-0072-10000000_TC-DIGEST-ON-RECORDS every record of every kind of agent run carries the variant', async () => {
  await withPlaces(async (places) => {
    await defineAgent(places, 'chooser', { 'agent.md': definitionText('Choose.'), 'agent.variants.json': variantsFile({ base: {} }) });
    await defineAgent(places, 'plain', { 'agent.md': definitionText('Plain.') });
    const inline = { systemPrompt: 'Inline.', tools: ['read'], allowCommands: [], maxRounds: 2 };
    const check = async (records: readonly Json[], count: number, members: readonly string[], label: string): Promise<void> => {
      assert.equal(records.length, count, label);
      assert.equal(roundsOf(records).length, count - 1, label);
      ownOf(records);
      await assertRecordsValid(records);
      assert.deepEqual(Object.keys(variantOf(records, label)).sort(), members, label);
    };
    const named = ['digest', 'name', 'selection'];

    for (const { label, script, options, stopReason, count } of [
      { label: 'a final answer', script: [readCall, answer('Done.')], options: {}, stopReason: 'final_answer', count: 3 },
      { label: 'the round limit', script: [readCall, readCall], options: { maxRounds: 2 }, stopReason: 'max_rounds', count: 3 },
      { label: 'a provider call that fails', script: [], options: {}, stopReason: 'error', count: 2 },
    ]) {
      const store = new RecordingStore();
      const { run: result } = await runAgent({ agent: 'chooser', prompt: 'Go.', workspace: places.workspace, provider: createScriptedProvider(script), runStore: store, ...options });
      assert.equal(result.stopReason, stopReason, `${label}: ${JSON.stringify(result.errors)}`);
      await check(store.records, count, named, label);
    }

    for (const agent of ['plain', inline]) {
      const store = new RecordingStore();
      await runAgent({ agent, prompt: 'Go.', workspace: places.workspace, provider: createScriptedProvider([answer('Done.')]), runStore: store });
      await check(store.records, 2, ['digest'], typeof agent === 'string' ? 'a named agent without variants' : 'an inline definition');
    }

    await withFake([finalReply('done')], async () => {
      let before = await storedRecords(places);
      const command = async (args: readonly string[]): Promise<Captured> => {
        const result = await run(args, places);
        assert.equal(result.exitCode, 0, result.stderr);
        const records = await newRecords(places, before);
        await check(records, 2, ['digest'], args.join(' '));
        before = await storedRecords(places);
        return result;
      };
      await command(['agent', 'Go.']);
      const started = await command(['agent', '-c', 'Go.', '--print-chat-id']);
      const chatId = /^export LLM_CHAT_ID="([^"]+)"\n$/u.exec(started.stdout)?.[1];
      assert.ok(chatId, started.stdout);
      await withEnvironment({ LLM_CHAT_ID: chatId }, () => command(['agent', '--continue', 'Go on.']));
    });
  });
});

// SDLC-TEST-CASE: WI-0072-10000000_TC-DIGEST-CHANGES
test('WI-0072-10000000_TC-DIGEST-CHANGES the digest changes with the prompt and with every other value the run uses', async () => {
  await withPlaces(async (places) => {
    const digestOf = async (agent: string, options: Json = {}): Promise<string> => {
      const store = new RecordingStore();
      const { run: result } = await runAgent({ agent, prompt: 'Go.', workspace: places.workspace, provider: createScriptedProvider([answer(ANSWER)]), runStore: store, ...options });
      assert.equal(result.stopReason, 'final_answer', JSON.stringify(result.errors));
      return variantOf(store.records, agent).digest as string;
    };
    interface Base {
      prompt: string;
      tools: string[];
      allow: string[];
      maxRounds: number;
      provider: string;
      model: string;
      thinking: string;
      schema: object;
    }
    const base: Base = { prompt: 'Find problems.', tools: ['read'], allow: ['git'], maxRounds: 3, provider: 'provider-one', model: 'model-one', thinking: 'low', schema: OUTPUT_SCHEMA };
    const define = (values: Base) => defineAgent(places, 'critic', {
      'agent.md': definitionText(values.prompt, { tools: values.tools, allow: values.allow, maxRounds: values.maxRounds, extra: [`provider: ${values.provider}`, `model: ${values.model}`, `thinking: ${values.thinking}`] }),
      'agent.outputSchema.json': values.schema,
    });
    const changes: readonly Partial<Base>[] = [
      { prompt: 'Find the worst problem.' },
      { tools: ['read', 'list'] },
      { allow: ['npm'] },
      { maxRounds: 4 },
      { provider: 'provider-two' },
      { model: 'model-two' },
      { thinking: 'medium' },
      { schema: { ...OUTPUT_SCHEMA, title: 'Findings' } },
    ];
    await define(base);
    const digests = [await digestOf('critic')];
    for (const change of changes) {
      await define({ ...base, ...change });
      digests.push(await digestOf('critic'));
    }
    assert.equal(new Set(digests).size, changes.length + 1, JSON.stringify(digests));

    await define(base);
    const withOption = await digestOf('critic', { settings: { model: 'model-two' } });
    assert.notEqual(withOption, digests[0]);
    await define({ ...base, model: 'model-two' });
    assert.equal(withOption, await digestOf('critic'));

    const files = { 'agent.md': definitionText('Base.'), 'agent.variants.json': variantsFile({ v: { systemPromptFile: 'v.md' } }) };
    await defineAgent(places, 'chooser', { ...files, 'v.md': 'The first text.' });
    const first = await digestOf('chooser');
    await defineAgent(places, 'chooser', { ...files, 'v.md': 'The second text.' });
    assert.notEqual(await digestOf('chooser'), first);
  });
});

// SDLC-TEST-CASE: WI-0072-10000000_TC-DIGEST-UNRELATED
test('WI-0072-10000000_TC-DIGEST-UNRELATED an unrelated edit leaves the digest unchanged', async () => {
  await withPlaces(async (places) => {
    const elsewhere = join(places.base, 'elsewhere');
    await mkdir(elsewhere);
    const variants = { champion: { model: 'model-champion' }, challenger: { model: 'model-challenger' } };
    const original = { 'agent.md': definitionText('Base.'), 'agent.variants.json': variantsFile(variants) };
    const variantWith = async (files: Readonly<Record<string, string | object>>, options: Json = {}): Promise<Json> => {
      await defineAgent(places, 'chooser', files);
      const store = new RecordingStore();
      const { run: result } = await runAgent({ agent: 'chooser', prompt: 'Go.', workspace: places.workspace, provider: createScriptedProvider([answer('Done.')]), runStore: store, ...options });
      assert.equal(result.stopReason, 'final_answer', JSON.stringify(result.errors));
      return variantOf(store.records, 'chooser');
    };
    const first = await variantWith(original);
    const edits: readonly { readonly label: string; readonly files?: Readonly<Record<string, string | object>>; readonly options?: Json; readonly name?: string }[] = [
      { label: 'the description', files: { ...original, 'agent.md': definitionText('Base.', { description: 'Another description.' }) } },
      { label: 'a comment in the front matter', files: { ...original, 'agent.md': definitionText('Base.', { extra: ['# A comment.'] }) } },
      { label: 'another variant', files: { ...original, 'agent.variants.json': variantsFile({ ...variants, challenger: { model: 'model-new' } }) } },
      { label: 'the name of the variant', files: { ...original, 'agent.variants.json': variantsFile({ winner: variants.champion, challenger: variants.challenger }) }, name: 'winner' },
      { label: 'the task prompt and the workspace', options: { prompt: 'Another task.', workspace: elsewhere } },
    ];
    for (const edit of edits) {
      const variant = await variantWith(edit.files ?? original, edit.options);
      assert.equal(variant.digest, first.digest, edit.label);
      assert.equal(variant.name, edit.name ?? 'champion', edit.label);
    }
  });
});

// SDLC-TEST-CASE: WI-0072-10000000_TC-RUNS-VARIANT
test('WI-0072-10000000_TC-RUNS-VARIANT llm runs --variant selects the records of agent runs by their digest', async () => {
  await withPlaces(async (places) => {
    await defineAgent(places, 'critic', { 'agent.md': definitionText('The first prompt.') });
    await withFake([finalReply('done')], async () => {
      const agentRun = async (): Promise<{ readonly ids: string[]; readonly digest: string }> => {
        const before = await storedRecords(places);
        const result = await run(['agent', '--agent', 'critic', 'Go.'], places);
        assert.equal(result.exitCode, 0, result.stderr);
        const records = await newRecords(places, before);
        assert.equal(records.length, 2);
        return { ids: records.map((record) => record.runId as string), digest: variantOf(records, 'critic').digest as string };
      };
      const first = await agentRun();
      const second = await agentRun();
      await defineAgent(places, 'critic', { 'agent.md': definitionText('The edited prompt.') });
      const third = await agentRun();
      assert.equal(second.digest, first.digest);
      assert.notEqual(third.digest, first.digest);

      for (const [digest, ids] of [[first.digest, [...first.ids, ...second.ids]], [third.digest, third.ids]] as const) {
        const listed = await run(['runs', '--variant', digest, '--format=jsonl'], places);
        assert.equal(listed.exitCode, 0, listed.stderr);
        const printed = listed.stdout.split('\n').filter(Boolean).map((line) => (JSON.parse(line) as Json).runId as string);
        assert.deepEqual(printed.sort(), [...ids].sort());
      }
    });
  });
});
