// The agent run as a library call (WI-0071): `runAgent` from the root entry with an inline or a named definition,
// injected run and chat-session stores, the agent events of agent-event/v1 and the transcript opt-in. Every case is
// provider-free: scripted providers (llm/testing), in-memory stores and temporary directories.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
// Looked up at call time, so the file also loads against a source that has none of the new exports yet.
import * as library from '../src/index.js';
import type { ChatSessionStore, RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import { createScriptedProvider, type ScriptedProvider, type ScriptedResponse } from '../src/testing.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AGENT_EVENT_SCHEMA_PATH = 'schemas/agent-event/v1/agent-event.schema.json';
const V4 = 'https://schemas.handschuh.dev/llm/run-record/v4';
const V5 = 'https://schemas.handschuh.dev/llm/run-record/v5';

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

type Json = Record<string, any>;

const runAgent = (options: library.RunAgentOptions): Promise<library.RunAgentResult> => library.runAgent(options);

async function readJson(path: string): Promise<Json> {
  return JSON.parse(await readFile(join(repositoryRoot, path), 'utf8')) as Json;
}

/** A JSON Schema of the repository compiled with Ajv 2020 after the schemas it references were added. */
async function compiled(path: string, references: readonly string[] = []): Promise<ValidateFunction> {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  for (const reference of references) ajv.addSchema(await readJson(reference));
  return ajv.compile(await readJson(path));
}

function assertValid(validate: ValidateFunction, documents: readonly unknown[]): void {
  for (const document of documents) assert.equal(validate(document), true, `${JSON.stringify(document)}: ${JSON.stringify(validate.errors)}`);
}

/** FIX-RECORDING-STORE: an in-memory run store that keeps every appended record. */
class RecordingStore implements RunStore {
  readonly records: Json[] = [];

  async append(record: RunRecord): Promise<void> {
    this.records.push(structuredClone(record) as unknown as Json);
  }

  async read(runId: string): Promise<RunRecord | undefined> {
    return this.records.find((record) => record.runId === runId) as RunRecord | undefined;
  }

  async *iterate(): AsyncGenerator<RunStoreEntry> {
    for (const record of this.records) yield { record: record as RunRecord };
  }
}

/** FIX-SESSION-STORE: an in-memory chat-session store that keeps every saved session and loads it by chat ID. */
class SessionStore implements ChatSessionStore {
  readonly sessions = new Map<string, Json>();

  async load(chatId: string): Promise<any> {
    return this.sessions.get(chatId);
  }

  async save(session: any): Promise<string> {
    this.sessions.set(session.chatId, structuredClone(session) as Json);
    return session.chatId as string;
  }

  async query(): Promise<readonly string[]> {
    return [...this.sessions.keys()];
  }
}

/** FIX-RECORDING-OBSERVER: keeps a copy of every event in the order received. */
function recorder(): { readonly events: Json[]; readonly observer: (event: library.AgentEvent) => void } {
  const events: Json[] = [];
  return { events, observer: (event) => { events.push(structuredClone(event) as unknown as Json); } };
}

const types = (events: readonly Json[]): string[] => events.map((event) => event.type as string);

/** FIX-WORKSPACE and the other temporary directories of one test, removed afterwards. */
async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'llm-run-agent-')));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function withEnvironment<T>(values: Readonly<Record<string, string>>, operation: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    return await operation();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** FIX-AGENT-DIRECTORY: a temporary configuration whose `agentDirectories` lists one directory with the given definitions. */
function withAgents<T>(definitions: Readonly<Record<string, string>>, operation: () => Promise<T>): Promise<T> {
  return withDirectory(async (base) => {
    const configuration = join(base, 'configuration');
    const agents = join(base, 'agents');
    await mkdir(configuration);
    await mkdir(agents);
    for (const [name, text] of Object.entries(definitions)) {
      await mkdir(join(agents, name));
      await writeFile(join(agents, name, 'agent.md'), text);
    }
    await writeFile(join(configuration, 'config.json'), JSON.stringify({ agentDirectories: [agents] }));
    return withEnvironment({ LLM_CONFIG: configuration }, operation);
  });
}

const INLINE: library.InlineAgentDefinition = {
  systemPrompt: 'You inspect the workspace.',
  tools: ['read', 'write', 'list'],
  allowCommands: [],
  maxRounds: 5,
  provider: 'fake',
  model: 'test/model',
};

const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: args });
const calls = (...batch: readonly ReturnType<typeof toolCall>[]): ScriptedResponse => ({ decision: 'continue', toolCalls: [batch] });
const answer = (content: string): ScriptedResponse => ({ content });
const offered = (request: ScriptedProvider['requests'][number]): string[] => (request.toolOptions?.tools ?? []).map((tool) => tool.name);
const notes = (workspace: string): Promise<void> => writeFile(join(workspace, 'notes.txt'), 'The notes of the workspace.\n');

/** A two-round run: one `read_file` call of notes.txt, then the final answer. */
const readThenAnswer = (): ScriptedProvider => createScriptedProvider([calls(toolCall('c1', 'read_file', { path: 'notes.txt' })), answer('Done.')]);

/** The names in backticks of the list items of a README subsection. */
function listedNames(markdown: string): string[] {
  const names: string[] = [];
  let inItem = false;
  for (const line of markdown.split('\n')) {
    if (line.startsWith('- ')) inItem = true;
    else if (!/^\s+\S/u.test(line)) inItem = false;
    if (inItem) names.push(...[...line.matchAll(/`([^`]+)`/gu)].map((match) => match[1]!));
  }
  return names;
}

function section(markdown: string, marker: string, heading: string): string {
  const start = markdown.indexOf(`\n${marker} ${heading}\n`);
  assert.notEqual(start, -1, `missing section: ${marker} ${heading}`);
  const rest = markdown.slice(start + 1);
  const next = new RegExp(`\\n#{2,${marker.length}} `, 'u').exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

async function markdownFiles(directory: string): Promise<string[]> {
  if (!existsSync(directory)) return [];
  const entries = await readdir(directory, { recursive: true });
  return entries.filter((entry) => entry.endsWith('.md')).map((entry) => join(directory, entry));
}

async function rejection(operation: () => Promise<unknown>): Promise<unknown> {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  assert.fail('the call must reject');
}

// ---------------------------------------------------------------------------------------------
// WI-0071_REQ_001: the exported function
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0071-10000000_TC-INLINE-RUN
test('WI-0071-10000000_TC-INLINE-RUN runAgent runs an inline definition over the workspace tools and resolves with the agent-run/v1 document', async () => {
  await withDirectory(async (workspace) => {
    await notes(workspace);
    const provider = readThenAnswer();
    const { run, chatId } = await runAgent({
      agent: { systemPrompt: 'You read notes.', tools: ['read', 'list'], allowCommands: [], maxRounds: 5 },
      prompt: 'Read the notes.',
      workspace,
      settings: { provider: 'fake', model: 'test/model' },
      provider,
      runStore: new RecordingStore(),
    });
    assertValid(await compiled('schemas/agent-run/v1/agent-run.schema.json'), [run]);
    assert.equal(run.stopReason, 'final_answer', JSON.stringify(run.errors));
    assert.equal(run.rounds, 2);
    assert.equal(run.toolCalls, 1);
    assert.equal(run.output, 'Done.');
    assert.equal(chatId, null);
    assert.equal(provider.requests.length, 2);
    for (const request of provider.requests) {
      assert.deepEqual(offered(request), ['read_file', 'list_directory']);
      assert.deepEqual(request.messages?.[0], { role: 'system', content: 'You read notes.' });
    }
    const toolMessages = (provider.requests[1]!.messages ?? []).filter((message) => message.role === 'tool');
    assert.equal(toolMessages.length, 1);
    assert.ok(toolMessages[0]!.content!.includes('The notes of the workspace.'));
  });
});

// SDLC-TEST-CASE: WI-0071-10000000_TC-NAMED-AGENT
test('WI-0071-10000000_TC-NAMED-AGENT runAgent runs a named agent from the configured agent directories', async () => {
  const definition = ['---', 'description: Runs one command.', 'tools: [read, run]', 'allowCommands:', `  - ${JSON.stringify(process.execPath)}`, 'maxRounds: 2', 'provider: p-one', 'model: test/m-one', 'thinking: low', '---', 'You run commands.', ''].join('\n');
  await withAgents({ runner: definition }, () => withDirectory(async (workspace) => {
    let round = 0;
    const provider = createScriptedProvider(() => calls(toolCall(`c${round += 1}`, 'run_command', { argv: [process.execPath, '-e', ''] })));
    const store = new RecordingStore();
    const { run } = await runAgent({ agent: 'runner', prompt: 'Run it.', workspace, provider, runStore: store });
    assert.equal(provider.requests.length, 2);
    for (const request of provider.requests) {
      assert.deepEqual(request.messages?.[0], { role: 'system', content: 'You run commands.' });
      assert.deepEqual(offered(request), ['read_file', 'run_command']);
      assert.equal(request.provider, 'p-one');
      assert.equal(request.model, 'test/m-one');
      assert.equal(request.thinking, 'low');
    }
    assert.equal(run.stopReason, 'max_rounds', JSON.stringify(run.errors));
    assert.equal(store.records.length, 3);
    for (const record of store.records) assert.equal(record.requestName, 'runner');
    const rounds = store.records.filter((record) => record.parentRunId === run.runId);
    assert.deepEqual(rounds.map((record) => record.toolCallDetails.map((detail: Json) => [detail.name, detail.outcome])), [[['run_command', 'ok']], [['run_command', 'ok']]]);
  }));
});

// SDLC-TEST-CASE: WI-0071-10000000_TC-OPTIONS-REPLACE
test('WI-0071-10000000_TC-OPTIONS-REPLACE the options tools, allowCommands, maxRounds and settings replace the values of the definition', async () => {
  await withDirectory(async (workspace) => {
    const definition: library.InlineAgentDefinition = { systemPrompt: 'You list.', tools: ['read'], allowCommands: ['definition-command'], maxRounds: 5, provider: 'p-one', model: 'test/m-one', thinking: 'low' };
    const attempt = async (allowCommands: readonly string[] | undefined) => {
      const provider = createScriptedProvider(() => calls(toolCall('c1', 'run_command', { argv: [process.execPath, '-e', ''] })));
      const store = new RecordingStore();
      const { run } = await runAgent({
        agent: definition,
        prompt: 'Run it.',
        workspace,
        tools: ['list', 'run'],
        ...(allowCommands === undefined ? {} : { allowCommands }),
        maxRounds: 1,
        settings: { model: 'test/m-two', thinking: 'medium' },
        provider,
        runStore: store,
      });
      const [round] = store.records.filter((record) => record.parentRunId === run.runId);
      return { provider, run, details: (round!.toolCallDetails as Json[]).map((detail) => [detail.name, detail.outcome]) };
    };

    const given = await attempt([process.execPath]);
    assert.equal(given.provider.requests.length, 1);
    const [request] = given.provider.requests;
    assert.deepEqual(offered(request!), ['list_directory', 'run_command']);
    assert.equal(request!.provider, 'p-one');
    assert.equal(request!.model, 'test/m-two');
    assert.equal(request!.thinking, 'medium');
    assert.equal(given.run.stopReason, 'max_rounds', JSON.stringify(given.run.errors));
    assert.deepEqual(given.details, [['run_command', 'ok']]);

    assert.deepEqual((await attempt(undefined)).details, [['run_command', 'error']]);
  });
});

// SDLC-TEST-CASE: WI-0071-10000000_TC-CANNOT-START
test('WI-0071-10000000_TC-CANNOT-START a run that cannot start rejects before any provider call and writes nothing', async () => {
  await withAgents({}, () => withDirectory(async (workspace) => {
    const attempts: readonly (readonly [Partial<library.RunAgentOptions>, string | undefined])[] = [
      [{ agent: 'missing' }, 'CONFIGURATION_INVALID'],
      [{ agent: INLINE, workspace: join(workspace, 'does-not-exist') }, undefined],
    ];
    for (const [overrides, code] of attempts) {
      const provider = readThenAnswer();
      const runStore = new RecordingStore();
      const sessionStore = new SessionStore();
      const error = await rejection(() => runAgent({ agent: INLINE, prompt: 'Start.', workspace, provider, runStore, sessionStore, ...overrides }));
      assert.ok(error instanceof library.LlmFailure, String(error));
      if (code !== undefined) assert.equal(error.code, code);
      assert.equal(provider.requests.length, 0);
      assert.equal(runStore.records.length, 0);
      assert.equal(sessionStore.sessions.size, 0);
    }
  }));
});

// SDLC-TEST-CASE: WI-0071-10000000_TC-INVALID-OPTIONS
test('WI-0071-10000000_TC-INVALID-OPTIONS options a run cannot start with reject before any provider call and write nothing', async () => {
  await withDirectory(async (workspace) => {
    const runner: library.InlineAgentDefinition = { ...INLINE, tools: ['run'], allowCommands: [process.execPath] };
    const attempts: readonly (readonly [string, Json])[] = [
      ['no agent', { agent: null }],
      ['maxRounds 0', { maxRounds: 0 }],
      ['the run tool with an emptied allowlist', { agent: runner, allowCommands: [] }],
      ['an unknown tool name', { tools: ['delete'] }],
      ['an empty operationId', { operationId: '' }],
      ['an empty prompt', { prompt: '' }],
      ['an empty workspace', { workspace: '' }],
      ['an unknown thinking level', { settings: { thinking: 'most' } }],
      ['an inline definition without a system prompt', { agent: { tools: ['read'], allowCommands: [], maxRounds: 1 } }],
      ['an inline definition without maxRounds', { agent: { systemPrompt: 'x', tools: ['read'], allowCommands: [] } }],
      // No run record can hold these tags, so the run store would refuse every record of the run.
      ['a tag with an empty name', { tags: { '': 'core' } }],
      ['a tag value that is not a string', { tags: { team: 1 } }],
      ['tags that are a string', { tags: 'core' }],
      ['tags that are null', { tags: null }],
      ['tags that are an array', { tags: ['core'] }],
    ];
    for (const [label, overrides] of attempts) {
      const provider = readThenAnswer();
      const runStore = new RecordingStore();
      const sessionStore = new SessionStore();
      const error = await rejection(() => runAgent({ agent: INLINE, prompt: 'Start.', workspace, provider, runStore, sessionStore, ...overrides } as never));
      assert.ok(error instanceof library.LlmFailure, `${label}: ${String(error)}`);
      if ('tags' in overrides) assert.equal(error.code, 'REQUEST_INVALID', label);
      assert.equal(provider.requests.length, 0, label);
      assert.equal(runStore.records.length, 0, label);
      assert.equal(sessionStore.sessions.size, 0, label);
    }
  });
});

// SDLC-TEST-CASE: WI-0071-10000000_TC-SIGNAL
test('WI-0071-10000000_TC-SIGNAL an aborted signal stops the run before its next provider call, and the cancelled round and the session are still recorded', async () => {
  await withDirectory(async (workspace) => {
    await notes(workspace);
    const controller = new AbortController();
    const provider = readThenAnswer();
    const runStore = new RecordingStore();
    const sessionStore = new SessionStore();
    const events: Json[] = [];
    const { run, chatId } = await runAgent({
      agent: INLINE,
      prompt: 'Read the notes.',
      workspace,
      provider,
      runStore,
      sessionStore,
      signal: controller.signal,
      observer: (event) => {
        events.push(structuredClone(event) as unknown as Json);
        if (event.type === 'tool-call' && event.round === 1) controller.abort();
      },
    });
    assert.equal(provider.requests.length, 1);
    assert.equal(run.stopReason, 'error');
    assert.deepEqual(run.errors.map((error) => error.code), ['CANCELLED']);
    assert.equal(runStore.records.length, 3);
    const cancelled = runStore.records[1]!;
    assert.equal(cancelled.parentRunId, run.runId);
    assert.equal(cancelled.status, 'cancelled');
    assert.deepEqual(types(events), ['tool-call', 'round', 'round']);
    const last = events[2]!;
    assert.equal(last.round, 2);
    assert.equal(last.status, 'cancelled');
    assert.equal(last.roundRunId, cancelled.runId);
    assert.equal(sessionStore.sessions.size, 1);
    assert.ok(typeof chatId === 'string' && chatId.length > 0);
    assert.ok(await sessionStore.load(chatId));
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0071_REQ_002: the injected stores
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0071-10000000_TC-INJECTED-STORES
test('WI-0071-10000000_TC-INJECTED-STORES every record and the session are in the injected stores and none is on disk', async () => {
  await withDirectory(async (base) => {
    const workspace = join(base, 'workspace');
    const runRoot = join(base, 'runs');
    const sessionRoot = join(base, 'sessions');
    for (const directory of [workspace, runRoot, sessionRoot]) await mkdir(directory);
    await notes(workspace);
    await withEnvironment({ LLM_RUN_STORE: 'jsonl', LLM_RUN_STORE_ROOT: runRoot, LLM_CHAT_SESSION_ROOT: sessionRoot }, async () => {
      const runStore = new RecordingStore();
      const sessionStore = new SessionStore();
      const { run, chatId } = await runAgent({ agent: { ...INLINE, tools: ['read'] }, prompt: 'Read the notes.', workspace, provider: readThenAnswer(), runStore, sessionStore });
      assert.equal(run.stopReason, 'final_answer', JSON.stringify(run.errors));
      assert.equal(runStore.records.length, 3);
      assert.equal(runStore.records.filter((record) => record.parentRunId === run.runId).length, 2);
      assert.equal(runStore.records.filter((record) => record.runId === run.runId).length, 1);
      assert.equal(sessionStore.sessions.size, 1);
      assert.ok(typeof chatId === 'string' && chatId.length > 0);
      const session = await sessionStore.load(chatId);
      assert.deepEqual(session.agent, { workspace, tools: ['read'], allowCommands: [] });
      assert.deepEqual(session.history, [
        { role: 'system', content: INLINE.systemPrompt },
        { role: 'user', content: 'Read the notes.' },
        { role: 'assistant', content: null, toolCalls: [toolCall('c1', 'read_file', { path: 'notes.txt' })] },
        { role: 'tool', toolCallId: 'c1', content: JSON.stringify({ content: 'The notes of the workspace.\n', truncated: false }) },
        { role: 'assistant', content: 'Done.', toolCalls: [] },
      ]);
    });
    assert.deepEqual(await readdir(runRoot), []);
    assert.deepEqual(await readdir(sessionRoot), []);
  });
});

// SDLC-TEST-CASE: WI-0071-10000000_TC-NO-SESSION
test('WI-0071-10000000_TC-NO-SESSION chatId is null when no provider was called and when the session store rejects the save', async () => {
  await withDirectory(async (workspace) => {
    await notes(workspace);
    const controller = new AbortController();
    controller.abort();
    const uncalled = readThenAnswer();
    const sessionStore = new SessionStore();
    const cancelled = await runAgent({ agent: INLINE, prompt: 'Start.', workspace, provider: uncalled, runStore: new RecordingStore(), sessionStore, signal: controller.signal });
    assert.equal(uncalled.requests.length, 0);
    assert.deepEqual(cancelled.run.errors.map((error) => error.code), ['CANCELLED']);
    assert.equal(cancelled.chatId, null);
    assert.equal(sessionStore.sessions.size, 0);

    let saves = 0;
    const rejecting: ChatSessionStore = {
      load: async () => undefined,
      query: async () => [],
      save: async () => {
        saves += 1;
        throw new Error('the session store is full');
      },
    };
    const unsaved = await runAgent({ agent: INLINE, prompt: 'Read the notes.', workspace, provider: readThenAnswer(), runStore: new RecordingStore(), sessionStore: rejecting });
    assert.equal(saves, 1);
    assert.equal(unsaved.run.stopReason, 'final_answer', JSON.stringify(unsaved.run.errors));
    assert.equal(unsaved.chatId, null);
  });
});

// SDLC-TEST-CASE: WI-0071-10000000_TC-TAGS-OPERATION
test('WI-0071-10000000_TC-TAGS-OPERATION tags and operationId are on every record of the run, and a run without them records what llm agent records', async () => {
  const versions = ['v1', 'v2', 'v3', 'v4'].map((version) => `schemas/run-record/${version}/run-record.schema.json`);
  const validators: Readonly<Record<string, ValidateFunction>> = {
    [V4]: await compiled('schemas/run-record/v4/run-record.schema.json', versions.slice(0, 3)),
    [V5]: await compiled('schemas/run-record/v5/run-record.schema.json', versions),
  };
  await withDirectory(async (workspace) => {
    await notes(workspace);
    const records = async (extra: Partial<library.RunAgentOptions>) => {
      const store = new RecordingStore();
      const { run } = await runAgent({ agent: INLINE, prompt: 'Read the notes.', workspace, provider: readThenAnswer(), runStore: store, ...extra });
      assert.equal(store.records.length, 3);
      for (const record of store.records) assertValid(validators[record.schema]!, [record]);
      return { run, records: store.records };
    };

    for (const record of (await records({ tags: { team: 'core' }, operationId: 'op-1' })).records) {
      assert.deepEqual(record.tags, { team: 'core' });
      assert.equal(record.operationId, 'op-1');
    }

    const plain = await records({});
    for (const record of plain.records) {
      assert.deepEqual(record.tags, {});
      assert.equal('operationId' in record, false);
    }
    assert.deepEqual(plain.records.filter((record) => record.parentRunId === plain.run.runId).map((record) => record.schema), [V4, V4]);
    const own = plain.records.find((record) => record.runId === plain.run.runId)!;
    assert.equal(own.schema, V5);
    assert.equal(own.aggregatesChildRuns, true);
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0071_REQ_003: the agent events
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0071-10000000_TC-EVENTS-LIVE
test('WI-0071-10000000_TC-EVENTS-LIVE the observer receives one event per tool call and per round, live, in order and equal to the round records', async () => {
  const validate = await compiled(AGENT_EVENT_SCHEMA_PATH);
  for (const operationId of ['op-1', undefined]) {
    await withDirectory(async (workspace) => {
      await notes(workspace);
      const created = join(workspace, 'created.txt');
      const events: Json[] = [];
      let settled = 0;
      const existed: boolean[] = [];
      const atRequest: [number, number][] = [];
      const script = [
        calls(toolCall('c1', 'read_file', { path: 'notes.txt' }), toolCall('c2', 'write_file', { path: 'created.txt', content: 'new' })),
        calls(toolCall('c3', 'list_directory', { path: '.' })),
        answer('Done.'),
      ];
      const provider = createScriptedProvider(() => {
        atRequest.push([events.length, settled]);
        return script[atRequest.length - 1]!;
      });
      const store = new RecordingStore();
      const { run } = await runAgent({
        agent: INLINE,
        prompt: 'Do the work.',
        workspace,
        provider,
        runStore: store,
        ...(operationId === undefined ? {} : { operationId }),
        observer: async (event) => {
          const first = events.length === 0;
          events.push(structuredClone(event) as unknown as Json);
          if (first) existed.push(existsSync(created));
          await delay(20);
          if (first) existed.push(existsSync(created));
          settled += 1;
        },
      });
      assert.equal(run.stopReason, 'final_answer', JSON.stringify(run.errors));
      assert.deepEqual(types(events), ['tool-call', 'tool-call', 'round', 'tool-call', 'round', 'round']);
      assert.equal(settled, 6, 'every event was received and its promise settled before runAgent resolved');
      assert.deepEqual(existed, [false, false]);
      assert.equal(existsSync(created), true);
      assert.deepEqual(atRequest, [[0, 0], [3, 3], [5, 5]]);

      assertValid(validate, events);
      for (const event of events) {
        assert.equal(event.runId, run.runId);
        assert.equal(event.operationId, operationId ?? null);
      }
      const rounds = events.filter((event) => event.type === 'round');
      assert.deepEqual(rounds.map((event) => event.round), [1, 2, 3]);
      for (const event of rounds) {
        const record = store.records.find((entry) => entry.runId === event.roundRunId)!;
        assert.equal(record.parentRunId, run.runId);
        for (const member of ['status', 'durationMs', 'usage', 'cost', 'toolCalls']) assert.deepEqual(event[member], record[member], member);
        const details = events.filter((entry) => entry.type === 'tool-call' && entry.round === event.round);
        assert.deepEqual(
          details.map((entry) => ({ name: entry.name, argumentsDigest: entry.argumentsDigest, outcome: entry.outcome, durationMs: entry.durationMs })),
          record.toolCallDetails,
        );
      }
      assert.deepEqual(events.filter((event) => event.type === 'tool-call').map((event) => event.round), [1, 1, 2]);
    });
  }
});

// SDLC-TEST-CASE: WI-0071-10000000_TC-EVENTS-NO-CONTENT
test('WI-0071-10000000_TC-EVENTS-NO-CONTENT without the opt-in no event holds a prompt, an argument value, a result or an answer', async () => {
  const validate = await compiled(AGENT_EVENT_SCHEMA_PATH);
  await withDirectory(async (workspace) => {
    const markers = ['MARK-SYSTEM', 'MARK-PROMPT', 'MARK-ARGUMENT', 'MARK-FILE', 'MARK-ANSWER'];
    await writeFile(join(workspace, 'secret.txt'), 'MARK-FILE');
    const provider = createScriptedProvider([
      calls(toolCall('c1', 'write_file', { path: 'written.txt', content: 'MARK-ARGUMENT' }), toolCall('c2', 'read_file', { path: 'secret.txt' })),
      answer('MARK-ANSWER'),
    ]);
    const { events, observer } = recorder();
    const { run } = await runAgent({ agent: { ...INLINE, systemPrompt: 'MARK-SYSTEM' }, prompt: 'MARK-PROMPT', workspace, provider, runStore: new RecordingStore(), observer });
    assert.equal(run.output, 'MARK-ANSWER', JSON.stringify(run.errors));
    for (const event of events) assert.ok(event.type === 'tool-call' || event.type === 'round', event.type);
    assert.ok(events.filter((event) => event.type === 'tool-call').length >= 2);
    const serialized = JSON.stringify(events);
    for (const marker of markers) assert.equal(serialized.includes(marker), false, marker);

    const call = events.find((event) => event.type === 'tool-call')!;
    const round = events.find((event) => event.type === 'round')!;
    assertValid(validate, [call, round]);
    assert.equal(validate({ ...call, arguments: {} }), false);
    assert.equal(validate({ ...call, result: 'x' }), false);
    assert.equal(validate({ ...round, message: 'x' }), false);
  });
});

// SDLC-TEST-CASE: WI-0071-10000000_TC-OBSERVER-FAILURE
test('WI-0071-10000000_TC-OBSERVER-FAILURE an observer that throws or rejects changes neither the run nor its records', async () => {
  await withDirectory(async (workspace) => {
    await notes(workspace);
    const attempt = async (observer: library.AgentObserver | undefined) => {
      const store = new RecordingStore();
      const { run } = await runAgent({ agent: INLINE, prompt: 'Read the notes.', workspace, provider: readThenAnswer(), runStore: store, ...(observer === undefined ? {} : { observer }) });
      const { runId: _runId, ...rest } = run;
      return { run: rest, statuses: store.records.map((record) => record.status as string) };
    };
    const plain = await attempt(undefined);
    assert.equal(plain.statuses.length, 3);
    let thrown = 0;
    let rejected = 0;
    assert.deepEqual(await attempt(() => {
      thrown += 1;
      throw new Error('observer');
    }), plain);
    assert.deepEqual(await attempt(() => {
      rejected += 1;
      return Promise.reject(new Error('observer'));
    }), plain);
    assert.equal(thrown, 3);
    assert.equal(rejected, 3);
  });
});

// ---------------------------------------------------------------------------------------------
// WI-0071_REQ_004: the transcript
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0071-10000000_TC-TRANSCRIPT-EQUALS-HISTORY
test('WI-0071-10000000_TC-TRANSCRIPT-EQUALS-HISTORY with transcript true the message events equal the session history the run saved', async () => {
  const validate = await compiled(AGENT_EVENT_SCHEMA_PATH);
  await withDirectory(async (workspace) => {
    await notes(workspace);
    const created = join(workspace, 'created.txt');
    const events: Json[] = [];
    const existed: boolean[] = [];
    const atRequest: number[] = [];
    const script = [
      calls(toolCall('c1', 'read_file', { path: 'notes.txt' }), toolCall('c2', 'write_file', { path: 'created.txt', content: 'new' })),
      answer('Done.'),
    ];
    const provider = createScriptedProvider(() => {
      atRequest.push(events.length);
      return script[atRequest.length - 1]!;
    });
    const sessionStore = new SessionStore();
    const { chatId } = await runAgent({
      agent: INLINE,
      prompt: 'Do the work.',
      workspace,
      provider,
      runStore: new RecordingStore(),
      sessionStore,
      transcript: true,
      observer: (event) => {
        events.push(structuredClone(event) as unknown as Json);
        if (event.type === 'message' && event.message.role === 'tool' && existed.length === 0) existed.push(existsSync(created));
      },
    });
    assert.deepEqual(types(events), ['message', 'message', 'message', 'tool-call', 'message', 'tool-call', 'message', 'round', 'message', 'round']);
    assertValid(validate, events);
    const session = await sessionStore.load(chatId!);
    assert.equal(session.history.length, 6);
    assert.deepEqual(events.filter((event) => event.type === 'message').map((event) => event.message), session.history);
    assert.deepEqual(existed, [false]);
    assert.deepEqual(atRequest, [2, 8]);
  });
});

// SDLC-TEST-CASE: WI-0071-10000000_TC-TRANSCRIPT-OPT-IN-ONLY
test('WI-0071-10000000_TC-TRANSCRIPT-OPT-IN-ONLY without transcript true there is no message event, and the opt-in leaves the records and the other events as they are', async () => {
  const attempt = (transcript: boolean) => withDirectory(async (workspace) => {
    await writeFile(join(workspace, 'secret.txt'), 'MARK-RESULT');
    const provider = createScriptedProvider([
      calls(toolCall('c1', 'write_file', { path: 'written.txt', content: 'MARK-ARGUMENT' }), toolCall('c2', 'read_file', { path: 'secret.txt' })),
      answer('MARK-ANSWER'),
    ]);
    const store = new RecordingStore();
    const { events, observer } = recorder();
    const { run } = await runAgent({ agent: { ...INLINE, systemPrompt: 'MARK-SYSTEM' }, prompt: 'MARK-PROMPT', workspace, provider, runStore: store, observer, transcript });
    assert.equal(run.output, 'MARK-ANSWER', JSON.stringify(run.errors));
    return { records: store.records, events };
  });
  const without = (value: Json, ...members: readonly string[]): Json => Object.fromEntries(Object.entries(value).filter(([name]) => !members.includes(name)));
  const comparable = (record: Json): Json => ({
    ...without(record, 'runId', 'parentRunId', 'startedAt', 'durationMs'),
    ...(record.toolCallDetails === undefined ? {} : { toolCallDetails: (record.toolCallDetails as Json[]).map((detail) => without(detail, 'durationMs')) }),
  });
  const contentFree = (events: readonly Json[]): Json[] => events.filter((event) => event.type !== 'message').map((event) => without(event, 'runId', 'roundRunId', 'at', 'durationMs'));

  const opted = await attempt(true);
  const plain = await attempt(false);
  assert.ok(opted.events.some((event) => event.type === 'message'));
  assert.equal(plain.events.some((event) => event.type === 'message'), false);
  assert.equal(plain.records.length, 3);
  assert.deepEqual(plain.records.map(comparable), opted.records.map(comparable));
  assert.deepEqual(contentFree(plain.events), contentFree(opted.events));
  const serialized = JSON.stringify([plain.records, opted.records]);
  for (const marker of ['MARK-SYSTEM', 'MARK-PROMPT', 'MARK-ARGUMENT', 'MARK-RESULT', 'MARK-ANSWER']) assert.equal(serialized.includes(marker), false, marker);
});

// ---------------------------------------------------------------------------------------------
// WI-0071_REQ_005: the root exports and their tiers
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0071-10000000_TC-LIBRARY-API-TIERS
test('WI-0071-10000000_TC-LIBRARY-API-TIERS the root exports runAgent and AGENT_EVENT_SCHEMA, and README.md "Library API" lists the new names in their tiers', async () => {
  assert.equal(typeof library.runAgent, 'function');
  assert.equal(library.AGENT_EVENT_SCHEMA, (await readJson(AGENT_EVENT_SCHEMA_PATH)).$id);
  const readme = await readFile(join(repositoryRoot, 'README.md'), 'utf8');
  const api = section(readme, '##', 'Library API');
  const stable = listedNames(section(api, '###', 'Stable exports'));
  const experimental = listedNames(section(api, '###', 'Experimental exports'));
  for (const [names, listed, other] of [
    [['runAgent', 'RunAgentOptions', 'RunAgentResult'], stable, experimental],
    [['AGENT_EVENT_SCHEMA', 'AgentEvent', 'AgentObserver'], experimental, stable],
  ] as const) {
    assert.deepEqual(names.filter((name) => !listed.includes(name)), [], 'not listed in its tier');
    assert.deepEqual(names.filter((name) => other.includes(name)), [], 'listed in the other tier');
  }
  for (const path of [join(repositoryRoot, 'README.md'), join(repositoryRoot, 'SKILL.md'), ...await markdownFiles(join(repositoryRoot, 'docs'))]) {
    assert.equal((await readFile(path, 'utf8')).replace(/\s+/gu, ' ').includes('does not export the agent loop'), false, path);
  }
});
