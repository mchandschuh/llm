import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { LlmFailure } from '../src/errors.js';
import * as root from '../src/index.js';
import type { RunRecord, RunStore, RunStoreEntry } from '../src/index.js';
import { createScriptedProvider } from '../src/testing.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

/** What the adapter module of one fixture holds and counts, shared with the test through `globalThis`. */
interface AdapterState {
  /** The settings each `createRunStore` and `createChatSessionStore` call received. */
  readonly runSettings: Record<string, unknown>[];
  readonly chatSettings: Record<string, unknown>[];
  readonly runStores: RunStore[];
  readonly chatStores: unknown[];
  readonly records: RunRecord[];
  readonly signals: Record<string, unknown>[];
  readonly sessions: Map<string, Record<string, any>>;
  readonly loads: string[];
  /** The operations performed on the run store. */
  operations: number;
}

interface Adapter {
  /** The absolute path of the ES module. */
  readonly module: string;
  /** The state, once the module has been evaluated. */
  state(): AdapterState;
  /** Whether the module was ever evaluated in this process. */
  evaluated(): boolean;
}

let adapterCount = 0;

/**
 * FIX-ADAPTER-MODULE: an ES module of its own in `directory` whose exports are `exports`. Evaluating it writes a
 * marker file beside it and registers its state.
 */
async function adapterModule(directory: string, exports: readonly ('createRunStore' | 'createChatSessionStore')[] = ['createRunStore', 'createChatSessionStore'], fileName?: string): Promise<Adapter> {
  adapterCount += 1;
  const key = `adapter-${process.pid}-${adapterCount}`;
  const module = join(directory, fileName ?? `${key}.mjs`);
  const marker = `${module}.evaluated`;
  const run = `export function createRunStore(settings) {
  state.runSettings.push(settings);
  const count = () => { state.operations += 1; };
  const store = {
    async append(record) { count(); if (!state.records.some((entry) => entry.runId === record.runId)) state.records.push(structuredClone(record)); },
    async read(runId) { count(); return state.records.find((entry) => entry.runId === runId); },
    async *iterate() { count(); for (const record of state.records) yield { record }; },
    async appendSignal(signal) { count(); state.signals.push(structuredClone(signal)); },
    async readSignals(runId) { count(); return state.signals.filter((signal) => signal.runId === runId); },
    async prune() { count(); return { records: 0, signals: 0 }; },
  };
  state.runStores.push(store);
  return store;
}
`;
  const chat = `export function createChatSessionStore(settings) {
  state.chatSettings.push(settings);
  const store = {
    async load(chatId) { state.loads.push(chatId); return structuredClone(state.sessions.get(chatId)); },
    async save(session) {
      const schema = 'https://schemas.handschuh.dev/llm/chat-session/' + ('agent' in session ? 'v2' : 'v1');
      state.sessions.set(session.chatId, structuredClone({ ...session, schema, updatedAt: new Date().toISOString() }));
    },
    async query() { return [...state.sessions.keys()].sort(); },
  };
  state.chatStores.push(store);
  return store;
}
`;
  await writeFile(module, `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'evaluated');
const all = (globalThis.llmTestAdapters ??= {});
const state = (all[${JSON.stringify(key)}] ??= { runSettings: [], chatSettings: [], runStores: [], chatStores: [], records: [], signals: [], sessions: new Map(), loads: [], operations: 0 });
${exports.includes('createRunStore') ? run : ''}${exports.includes('createChatSessionStore') ? chat : ''}`);
  return {
    module,
    state() {
      const found = (globalThis as unknown as { llmTestAdapters?: Record<string, AdapterState> }).llmTestAdapters?.[key];
      assert.ok(found, `the adapter module ${module} was not evaluated`);
      return found;
    },
    evaluated: () => existsSync(marker),
  };
}

/** Run `operation` with the named environment variables set (`undefined` removes one) and restore them afterwards. */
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

interface Fixture {
  readonly directory: string;
  /** The temporary HOME. */
  readonly home: string;
  /** The working directory the call runs in. */
  readonly work: string;
  /** The directory `LLM_CONFIG` names once `environmentConfig` wrote it. */
  readonly environment: string;
  readonly log: string;
  /** `<home>/.llm/runs`, the default root of the `jsonl` store. */
  readonly defaultRuns: string;
  homeConfig(content: unknown): Promise<void>;
  workConfig(content: unknown): Promise<void>;
  environmentConfig(content: unknown): Promise<void>;
  /** The replies of the fake claude CLI from now on; the log of invocations starts again. */
  replies(...stdout: readonly unknown[]): Promise<void>;
  /** The number of invocations of the fake claude CLI. */
  invocations(): Promise<number>;
}

const TEXT_REPLY = { subtype: 'success', is_error: false, result: 'model text' };
const AGENT_REPLY = { subtype: 'success', is_error: false, structured_output: { decision: 'stop', output: 'done' } };

async function writeConfig(directory: string, content: unknown): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'config.json'), JSON.stringify(content));
}

/**
 * FIX-TEMP-CONFIG and FIX-FAKE-CLAUDE: a temporary HOME and working directory, the fake claude CLI, and none of the
 * run store and chat-session variables, so that only the configuration files of the test select a store.
 */
async function withFixture<T>(operation: (fixture: Fixture) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'llm-store-adapters-')));
  const previousDirectory = process.cwd();
  try {
    const home = join(directory, 'home');
    const work = join(directory, 'work');
    const environment = join(directory, 'environment');
    const log = join(directory, 'invocations.jsonl');
    const responses = join(directory, 'responses.json');
    await mkdir(home);
    await mkdir(work);
    const fixture: Fixture = {
      directory,
      home,
      work,
      environment,
      log,
      defaultRuns: join(home, '.llm', 'runs'),
      homeConfig: (content) => writeConfig(join(home, '.llm'), content),
      workConfig: (content) => writeConfig(join(work, '.config'), content),
      environmentConfig: (content) => writeConfig(environment, content),
      async replies(...stdout) {
        await writeFile(responses, JSON.stringify(stdout.map((value) => ({ stdout: value }))));
        await rm(log, { force: true });
      },
      async invocations() {
        const text = await readFile(log, 'utf8').catch(() => '');
        return text.split('\n').filter(Boolean).length;
      },
    };
    await fixture.replies(TEXT_REPLY);
    process.chdir(work);
    return await withEnvironment({
      HOME: home,
      USERPROFILE: home,
      LLM_CONFIG: undefined,
      LLM_RUN_STORE: undefined,
      LLM_RUN_STORE_ROOT: undefined,
      LLM_CHAT_SESSION_STORE: undefined,
      LLM_CHAT_SESSION_ROOT: join(directory, 'chats'),
      LLM_CHAT_ID: undefined,
      LLM_CLAUDE_EXECUTABLE: FAKE,
      FAKE_CLAUDE_RESPONSES: responses,
      FAKE_CLAUDE_LOG: log,
    }, () => operation(fixture));
  } finally {
    process.chdir(previousDirectory);
    await rm(directory, { recursive: true, force: true });
  }
}

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCli(args: readonly string[]): Promise<Captured> {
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

async function failureCode(operation: () => Promise<unknown>, label: string): Promise<string> {
  try {
    await operation();
  } catch (error) {
    assert.ok(error instanceof LlmFailure, `${label}: expected an LlmFailure, got ${String(error)}`);
    return error.code;
  }
  assert.fail(`${label}: the store must not resolve`);
}

async function entries(store: RunStore): Promise<RunStoreEntry[]> {
  const found: RunStoreEntry[] = [];
  for await (const entry of store.iterate()) found.push(entry);
  return found;
}

/** The request of a session store test, without a provider. */
const SESSION = {
  chatId: 'chat-1',
  request: { schema: root.REQUEST_SCHEMA, task: 'hello', systemPrompt: 'Be brief.' },
  history: [{ role: 'user' as const, content: 'hello' }],
};

// ---------------------------------------------------------------------------------------------
// Adapters named in user configuration
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0073-10000000_TC-CLI-ADAPTER-COMPLETION
test('WI-0073-10000000_TC-CLI-ADAPTER-COMPLETION llm -p records its run in the run store adapter named in user configuration, and llm runs lists it from there', async () => {
  await withFixture(async (fixture) => {
    const adapter = await adapterModule(fixture.directory);
    await fixture.homeConfig({ runStore: { type: 'probe' }, storeAdapters: { probe: { module: adapter.module } } });

    const prompt = await runCli(['-p', 'hello']);
    assert.equal(prompt.exitCode, 0, prompt.stderr);
    assert.equal(prompt.stdout.trim(), 'model text');
    assert.equal(adapter.state().records.length, 1);
    assert.equal(existsSync(fixture.defaultRuns), false, 'the default jsonl store is not written');

    const listed = await runCli(['runs']);
    assert.equal(listed.exitCode, 0, listed.stderr);
    assert.ok(listed.stdout.includes(adapter.state().records[0]!.runId), listed.stdout);
  });
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-CLI-ADAPTER-CHAT-SESSION
test('WI-0073-10000000_TC-CLI-ADAPTER-CHAT-SESSION a chat saves and loads its session through the chat-session store adapter', async () => {
  await withFixture(async (fixture) => {
    const adapter = await adapterModule(fixture.directory, ['createChatSessionStore']);
    await fixture.homeConfig({ chatSessionStore: { type: 'probe' }, storeAdapters: { probe: { module: adapter.module } } });

    const started = await runCli(['-c', 'first question', '--print-chat-id']);
    assert.equal(started.exitCode, 0, started.stderr);
    const chatId = /^export LLM_CHAT_ID="([^"]+)"$/mu.exec(started.stdout)?.[1];
    assert.ok(chatId, started.stdout);
    assert.deepEqual([...adapter.state().sessions.keys()], [chatId]);

    const continued = await withEnvironment({ LLM_CHAT_ID: chatId }, () => runCli(['second question']));
    assert.equal(continued.exitCode, 0, continued.stderr);
    assert.deepEqual(adapter.state().loads, [chatId]);
    const history = adapter.state().sessions.get(chatId)!.history as { role: string; content: string }[];
    const users = history.filter((message) => message.role === 'user').map((message) => message.content);
    assert.equal(users.length, 2, JSON.stringify(history));
    assert.ok(users[0]!.includes('first question') && users[1]!.includes('second question'), JSON.stringify(users));
    assert.equal(existsSync(join(fixture.directory, 'chats')), false, 'no file-backed session is written');
  });
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-CLI-WORKDIR-ADAPTER-REFUSED
test('WI-0073-10000000_TC-CLI-WORKDIR-ADAPTER-REFUSED an adapter named only in the configuration of the working directory is never loaded', async () => {
  const ways = ['working directory', 'home', 'environment variable'] as const;
  for (const way of ways) {
    await withFixture(async (fixture) => {
      const adapter = await adapterModule(fixture.directory);
      const storeAdapters = { probe: { module: adapter.module } };
      const types = { runStore: { type: 'probe' } };
      await fixture.workConfig(way === 'working directory' ? { ...types, storeAdapters } : { storeAdapters });
      if (way === 'home') await fixture.homeConfig(types);
      await withEnvironment({ LLM_RUN_STORE: way === 'environment variable' ? 'probe' : undefined }, async () => {
        const listed = await runCli(['runs']);
        assert.equal(listed.exitCode, 1, way);
        assert.equal(listed.stdout, '', way);
        assert.equal(listed.stderr.trim().split('\n').length, 1, listed.stderr);
        const envelope = JSON.parse(listed.stderr) as { status: string; errors: { code: string; phase: string }[] };
        assert.equal(envelope.status, 'configuration_error', way);
        assert.equal(envelope.errors.length, 1, way);
        assert.equal(envelope.errors[0]!.code, 'CONFIGURATION_INVALID', way);
        assert.equal(envelope.errors[0]!.phase, 'configuration', way);

        const prompt = await runCli(['-p', 'hello', '--format=full']);
        const response = JSON.parse(prompt.stdout === '' ? prompt.stderr : prompt.stdout) as { errors: { code: string; message: string }[] };
        const invalid = response.errors.filter((error) => error.code === 'CONFIGURATION_INVALID');
        assert.equal(invalid.length, 1, JSON.stringify(response.errors));
        assert.match(invalid[0]!.message, /run store/u, way);
      });
      assert.equal(adapter.evaluated(), false, `${way}: the module must never be evaluated`);
    });

    await withFixture(async (fixture) => {
      const adapter = await adapterModule(fixture.directory);
      const storeAdapters = { probe: { module: adapter.module } };
      const types = { chatSessionStore: { type: 'probe' } };
      await fixture.workConfig(way === 'working directory' ? { ...types, storeAdapters } : { storeAdapters });
      if (way === 'home') await fixture.homeConfig(types);
      await withEnvironment({ LLM_CHAT_SESSION_STORE: way === 'environment variable' ? 'probe' : undefined }, async () => {
        const chat = await runCli(['-c', 'hello']);
        assert.equal(chat.exitCode, 1, `${way}: ${chat.stderr}`);
        const error = JSON.parse(chat.stderr) as { status: string; errors: unknown[] };
        assert.equal(typeof error.status, 'string', way);
        assert.equal(error.errors.length, 1, way);
        assert.equal(await fixture.invocations(), 0, `${way}: no provider call`);
      });
      assert.equal(adapter.evaluated(), false, `${way}: the module must never be evaluated`);
    });
  }
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-LIBRARY-RESOLVES-ADAPTER
test('WI-0073-10000000_TC-LIBRARY-RESOLVES-ADAPTER resolveRunStore and resolveChatSessionStore resolve adapters, registered types and built-in types by name', async () => {
  await withFixture(async (fixture) => {
    const adapter = await adapterModule(fixture.directory);
    await fixture.homeConfig({ runStore: { type: 'probe' }, chatSessionStore: { type: 'probe' }, storeAdapters: { probe: { module: adapter.module } } });
    const runStore = await root.resolveRunStore();
    assert.equal(runStore, adapter.state().runStores.at(-1));
    const chatStore = await root.resolveChatSessionStore();
    assert.equal(chatStore, adapter.state().chatStores.at(-1));
    const response = await root.complete(
      { schema: root.REQUEST_SCHEMA, task: 'hello', systemPrompt: 'Be brief.', provider: 'fake', model: 'test/model' },
      { provider: createScriptedProvider([{ content: 'ok' }]) },
    );
    assert.equal(response.status, 'success', JSON.stringify(response.errors));
    assert.deepEqual(response.errors, []);
    assert.deepEqual(adapter.state().records.map((record) => record.runId), [response.runId]);

    const registeredRun: RunStore = { append: async () => undefined, read: async () => undefined, async *iterate() { /* empty */ } };
    const registeredChat = { load: async () => undefined, save: async () => undefined, query: async () => [] };
    root.RunStoreFactory.register('lib-registered', () => registeredRun);
    root.ChatSessionStoreFactory.register('lib-registered', () => registeredChat);
    await withEnvironment({ LLM_RUN_STORE: 'lib-registered', LLM_CHAT_SESSION_STORE: 'lib-registered' }, async () => {
      assert.equal(await root.resolveRunStore(), registeredRun);
      assert.equal(await root.resolveChatSessionStore(), registeredChat);
    });

    const runs = join(fixture.directory, 'jsonl-runs');
    await withEnvironment({ LLM_RUN_STORE: 'jsonl', LLM_RUN_STORE_ROOT: runs }, async () => {
      const jsonl = await root.resolveRunStore();
      await jsonl.append(adapter.state().records[0]!);
      assert.equal((await entries(jsonl)).length, 1);
      assert.ok(existsSync(join(runs, `${adapter.state().records[0]!.startedAt.slice(0, 10)}.jsonl`)));
    });
    for (const type of ['file', 'tempFile']) {
      const sessions = join(fixture.directory, `${type}-sessions`);
      await withEnvironment({ LLM_CHAT_SESSION_STORE: type, LLM_CHAT_SESSION_ROOT: sessions }, async () => {
        await (await root.resolveChatSessionStore()).save(SESSION);
        assert.ok(existsSync(join(sessions, 'chat-1.json')), type);
      });
    }

    const lower = await adapterModule(fixture.directory);
    const upper = await adapterModule(fixture.directory);
    await fixture.homeConfig({ runStore: { type: 'layered' }, storeAdapters: { layered: { module: lower.module } } });
    await fixture.environmentConfig({ storeAdapters: { layered: { module: upper.module } } });
    await withEnvironment({ LLM_CONFIG: fixture.environment }, async () => {
      assert.equal(await root.resolveRunStore(), upper.state().runStores.at(-1));
    });
    assert.equal(lower.evaluated(), false, 'the module of the home file is not evaluated');
  });
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-ADAPTER-CONFIGURATION-FAILURES
test('WI-0073-10000000_TC-ADAPTER-CONFIGURATION-FAILURES a store that nothing resolves and a malformed storeAdapters entry fail with CONFIGURATION_INVALID', async () => {
  await withFixture(async (fixture) => {
    const relative = await adapterModule(fixture.work, ['createRunStore'], 'relative-adapter.mjs');
    const neither = await adapterModule(fixture.directory, []);
    const runOnly = await adapterModule(fixture.directory, ['createRunStore']);
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ['no entry', { other: { module: runOnly.module } }],
      ['storeAdapters is an array', [{ module: runOnly.module }]],
      ['a relative module', { probe: { module: './relative-adapter.mjs' } }],
      ['a module that names no file', { probe: { module: join(fixture.directory, 'absent.mjs') } }],
      ['a module that exports neither function', { probe: { module: neither.module } }],
    ];
    await withEnvironment({ LLM_RUN_STORE: 'probe', LLM_CHAT_SESSION_STORE: 'probe' }, async () => {
      for (const [label, storeAdapters] of cases) {
        await fixture.homeConfig({ storeAdapters });
        assert.equal(await failureCode(() => root.resolveRunStore(), label), 'CONFIGURATION_INVALID', label);
      }
      await fixture.homeConfig({ storeAdapters: { probe: { module: runOnly.module } } });
      assert.equal(await failureCode(() => root.resolveChatSessionStore(), 'no createChatSessionStore'), 'CONFIGURATION_INVALID');
    });
    assert.equal(relative.evaluated(), false, 'a relative module is never loaded');

    await fixture.homeConfig({ storeAdapters: [] });
    const runs = join(fixture.directory, 'jsonl-runs');
    await withEnvironment({ LLM_RUN_STORE: 'jsonl', LLM_RUN_STORE_ROOT: runs }, async () => {
      const store = await root.resolveRunStore();
      await store.append({
        schema: root.RUN_RECORD_SCHEMA, runId: 'kept', tags: {}, inputDigest: null, provider: null, model: null, attempts: 0, failedAttempts: 0,
        correctionRetries: 0, toolRounds: 0, toolCalls: 0, stopReason: null, startedAt: '2026-01-02T03:04:05.000Z', durationMs: 0, usage: {},
        cost: { amount: null, currency: null, source: 'unknown' }, status: 'success', schemaValid: null, errorCodes: [],
      } as RunRecord);
      assert.ok(existsSync(join(runs, '2026-01-02.jsonl')));
    });
  });
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-CLI-COMMANDS-USE-ADAPTER
test('WI-0073-10000000_TC-CLI-COMMANDS-USE-ADAPTER every command and library call that uses the configured store uses the adapter', async () => {
  await withFixture(async (fixture) => {
    const adapter = await adapterModule(fixture.directory);
    const requests = join(fixture.directory, 'requests');
    await mkdir(join(requests, 'echo', 'echo.eval'), { recursive: true });
    await writeFile(join(requests, 'echo', 'echo.prompt.md'), 'Say hello.');
    await writeFile(join(requests, 'echo', 'echo.eval', 'one.json'), JSON.stringify({
      schema: 'https://schemas.handschuh.dev/llm/eval-case/v1', parameters: {}, grader: { type: 'equals', expected: 'model text' },
    }));
    const workspace = join(fixture.directory, 'workspace');
    await mkdir(workspace);
    await fixture.homeConfig({
      requestsDirectory: requests,
      runStore: { type: 'probe' },
      chatSessionStore: { type: 'probe' },
      storeAdapters: { probe: { module: adapter.module } },
    });

    let runId = '';
    const commands: ReadonlyArray<readonly [() => readonly string[], unknown]> = [
      [() => ['req', 'echo'], TEXT_REPLY],
      [() => ['agent', '-c', 'hello', '--workspace', workspace], AGENT_REPLY],
      [() => ['eval', 'echo'], TEXT_REPLY],
      [() => ['feedback', runId, '--metric', 'quality', '--value', '1'], TEXT_REPLY],
      [() => ['runs', 'show', runId], TEXT_REPLY],
      [() => ['runs', 'summary', '--by', 'model'], TEXT_REPLY],
      [() => ['runs', 'export'], TEXT_REPLY],
      [() => ['runs', 'prune', '--older-than', '1d'], TEXT_REPLY],
    ];
    for (const [args, reply] of commands) {
      await fixture.replies(reply);
      const before = adapter.evaluated() ? adapter.state().operations : 0;
      const result = await runCli(args());
      const label = args().join(' ');
      assert.equal(result.exitCode, 0, `${label}: ${result.stderr}`);
      assert.ok(adapter.state().operations > before, `${label} performs an operation on the adapter's run store`);
      assert.doesNotMatch(`${result.stdout}${result.stderr}`, /could not be resolved|Unknown (run|chat session) store/u, label);
      runId ||= adapter.state().records[0]!.runId;
    }
    const sessions = [...adapter.state().sessions.values()];
    assert.equal(sessions.length, 1);
    assert.ok(sessions[0]!.agent, 'the saved session is an agent session');

    const records = adapter.state().records.length;
    await fixture.replies(TEXT_REPLY);
    const completed = await root.completeRequest({ requestName: 'echo', requestsDirectory: requests, provider: createScriptedProvider([{ content: 'ok' }]) });
    assert.deepEqual(completed.errors, []);
    assert.equal(adapter.state().records.length, records + 1);
    const signals = adapter.state().signals.length;
    await root.recordSignal({ runId, metric: 'library', value: 1 });
    assert.equal(adapter.state().signals.length, signals + 1);
    assert.equal(existsSync(fixture.defaultRuns), false, 'the default jsonl store is never written');
  });
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-CLI-CACHE-REUSE-ADAPTER
test('WI-0073-10000000_TC-CLI-CACHE-REUSE-ADAPTER llm runs cache-reuse reports the runs of the run store adapter, and fails when nothing resolves the store', async () => {
  await withFixture(async (fixture) => {
    const adapter = await adapterModule(fixture.directory);
    await fixture.homeConfig({ runStore: { type: 'probe' }, storeAdapters: { probe: { module: adapter.module } } });
    const prompt = await runCli(['-p', 'hello']);
    assert.equal(prompt.exitCode, 0, prompt.stderr);

    const before = adapter.state().operations;
    const reported = await runCli(['runs', 'cache-reuse', '--format=json']);
    assert.deepEqual([reported.exitCode, reported.stderr], [0, '']);
    const report = JSON.parse(reported.stdout) as { groups: { runs: number }[] };
    assert.deepEqual(report.groups.map((group) => group.runs), [1], reported.stdout);
    assert.ok(adapter.state().operations > before, 'the adapter run store is read');
    assert.equal(existsSync(fixture.defaultRuns), false, 'the default jsonl store is never written');

    await fixture.homeConfig({ runStore: { type: 'probe' } });
    const refused = await runCli(['runs', 'cache-reuse']);
    assert.deepEqual([refused.exitCode, refused.stdout], [1, ''], refused.stderr);
    const envelope = JSON.parse(refused.stderr) as { status: string; errors: { code: string; phase: string }[] };
    assert.equal(envelope.status, 'configuration_error');
    assert.deepEqual(envelope.errors.map((error) => [error.code, error.phase]), [['CONFIGURATION_INVALID', 'configuration']]);
  });
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-OPEN-SETTINGS
test('WI-0073-10000000_TC-OPEN-SETTINGS every member of the store settings reaches the store, merged member by member over the layers', async () => {
  await withFixture(async (fixture) => {
    const adapter = await adapterModule(fixture.directory);
    const lower = { type: 'settings-probe', url: 'http://a', options: { depth: 1 } };
    const upper = { url: 'http://b', flag: true };
    await fixture.homeConfig({ runStore: lower, chatSessionStore: lower, storeAdapters: { 'settings-probe': { module: adapter.module } } });
    await fixture.environmentConfig({ runStore: upper, chatSessionStore: upper });
    const assertSettings = (settings: Readonly<Record<string, unknown>> | undefined, label: string): void => {
      assert.ok(settings, label);
      assert.equal(settings.type, 'settings-probe', label);
      assert.equal(settings.url, 'http://b', label);
      assert.deepEqual(settings.options, { depth: 1 }, label);
      assert.equal(settings.flag, true, label);
    };
    await withEnvironment({ LLM_CONFIG: fixture.environment }, async () => {
      assertSettings(root.resolveRunStoreConfig(), 'resolveRunStoreConfig');
      assertSettings(root.resolveChatSessionStoreConfig(), 'resolveChatSessionStoreConfig');
      await root.resolveRunStore();
      await root.resolveChatSessionStore();
      assertSettings(adapter.state().runSettings.at(-1), 'createRunStore');
      assertSettings(adapter.state().chatSettings.at(-1), 'createChatSessionStore');

      const received: Record<string, unknown>[] = [];
      root.RunStoreFactory.register('settings-probe', (config) => {
        received.push(config);
        return { append: async () => undefined, read: async () => undefined, async *iterate() { /* empty */ } };
      });
      root.ChatSessionStoreFactory.register('settings-probe', (config) => {
        received.push(config);
        return { load: async () => undefined, save: async () => undefined, query: async () => [] };
      });
      await root.resolveRunStore();
      await root.resolveChatSessionStore();
      assert.equal(received.length, 2);
      assertSettings(received[0], 'RunStoreFactory.register');
      assertSettings(received[1], 'ChatSessionStoreFactory.register');
    });
  });
});
