import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { main } from '../src/cli.js';
import { ChatSessionStoreFactory, isAgentSession } from '../src/chat-session-store.js';
import { RunStoreFactory } from '../src/run-store.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FAKE = resolve(repositoryRoot, 'tests/fixtures/fake-claude.mjs');
const SESSION_V1 = 'https://schemas.handschuh.dev/llm/chat-session/v1';
const SESSION_V2 = 'https://schemas.handschuh.dev/llm/chat-session/v2';

interface Captured {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface Invocation {
  readonly argv: readonly string[];
  readonly stdin: string;
}

interface FakeResponse {
  readonly stdout: unknown;
  readonly stderr?: string;
  readonly exitCode?: number;
}

interface Fake {
  invocations(): Promise<Invocation[]>;
}

interface Message {
  readonly role: string;
  readonly content: string | null;
  readonly toolCallId?: string;
  readonly toolCalls?: readonly unknown[];
}

interface SessionFile {
  readonly schema: string;
  readonly chatId: string;
  readonly request: Record<string, unknown>;
  readonly agent?: { readonly workspace: string; readonly tools: readonly string[]; readonly allowCommands: readonly string[] };
  readonly history: readonly Message[];
  readonly updatedAt: string;
}

/** FIX-FAKE-CLAUDE: the reply envelope of the claude CLI for a structured output. */
const success = (structuredOutput: unknown): FakeResponse => ({ stdout: { subtype: 'success', is_error: false, structured_output: structuredOutput } });

/** A reply that calls tools; each call is [id, name, arguments]. */
const toolReply = (...calls: readonly (readonly [string, string, Record<string, unknown>])[]): FakeResponse => success({
  decision: 'continue',
  toolCalls: calls.map(([id, name, args]) => ({ id, name, arguments: args })),
});

const finalReply = (text: string): FakeResponse => success({ decision: 'stop', output: text });

/** The reply of a plain completion, as `llm -c` asks for one. */
const chatReply = (text: string): FakeResponse => ({ stdout: { subtype: 'success', is_error: false, result: text } });

const failingReply: FakeResponse = { stdout: { subtype: 'error_during_execution', is_error: true, result: 'the fake provider failed' }, exitCode: 1 };

/** FIX-FAKE-CLAUDE: replies come one per invocation, in order, and the last one repeats; the invocation log starts empty. */
async function withFake<T>(responses: readonly FakeResponse[], operation: (fake: Fake) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'llm-session-fake-'));
  const log = join(root, 'invocations.jsonl');
  const responsesPath = join(root, 'responses.json');
  await writeFile(responsesPath, JSON.stringify(responses));
  const overrides = { LLM_CLAUDE_EXECUTABLE: FAKE, FAKE_CLAUDE_RESPONSES: responsesPath, FAKE_CLAUDE_LOG: log };
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  const fake: Fake = {
    async invocations() {
      try {
        return (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as Invocation);
      } catch {
        return [];
      }
    },
  };
  try {
    return await operation(fake);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

/** FIX-TEMP-DIRS and FIX-SESSION-STORE-ROOT: a temporary base directory with a session-store root `store` in it, removed afterwards. */
async function withTemp<T>(operation: (base: string, store: string) => Promise<T>): Promise<T> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'llm-session-')));
  const store = join(base, 'store');
  try {
    return await operation(base, store);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

/**
 * Run `llm` in `cwd` with the given arguments against the session-store root `store`, with `chatId` as LLM_CHAT_ID (unset when
 * omitted), a temporary HOME and no LLM_CONFIG, and capture what it prints.
 */
async function run(args: readonly string[], cwd: string, store: string, chatId?: string): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
  const originalDirectory = process.cwd();
  const variables = ['HOME', 'LLM_CHAT_ID', 'LLM_CONFIG', 'LLM_CHAT_SESSION_STORE', 'LLM_CHAT_SESSION_ROOT'];
  const previous = Object.fromEntries(variables.map((key) => [key, process.env[key]]));
  process.env.HOME = cwd;
  process.env.LLM_CHAT_SESSION_STORE = 'tempFile';
  process.env.LLM_CHAT_SESSION_ROOT = store;
  delete process.env.LLM_CONFIG;
  if (chatId === undefined) delete process.env.LLM_CHAT_ID;
  else process.env.LLM_CHAT_ID = chatId;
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
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The jsonl run store at `root`. */
function runStoreAt(root: string) {
  return RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory: root });
}

/** The chat ID of the one `export LLM_CHAT_ID="<id>"` line a handoff prints. */
function handedOff(stdout: string): string {
  const match = /^export LLM_CHAT_ID="([A-Za-z0-9][A-Za-z0-9._-]{0,63})"\n$/u.exec(stdout);
  assert.ok(match, `stdout is exactly one export line: ${JSON.stringify(stdout)}`);
  return match[1]!;
}

async function sessionFiles(store: string): Promise<string[]> {
  try {
    return (await readdir(store)).sort();
  } catch {
    return [];
  }
}

async function readSession(store: string, chatId: string): Promise<SessionFile> {
  return JSON.parse(await readFile(join(store, `${chatId}.json`), 'utf8')) as SessionFile;
}

/** The stdin of a provider call lists its tools; the names it offers, sorted. */
function offeredTools(invocation: Invocation): string[] {
  const listed = /<tools><!\[CDATA\[(.*?)\]\]><\/tools>/su.exec(invocation.stdin);
  assert.ok(listed, 'the request lists its tools on stdin');
  return (JSON.parse(listed[1]!) as { name: string }[]).map((tool) => tool.name).sort();
}

/** The content of the tool message that answers the call `id` in the stdin of a provider call, or undefined. */
function toolMessage(invocation: Invocation, id: string): string | undefined {
  return new RegExp(`<message role="tool" toolCallId="${id}"><!\\[CDATA\\[(.*?)\\]\\]></message>`, 'su').exec(invocation.stdin)?.[1];
}

/** The messages after the system messages, as the loop persists them. */
function afterSystem(session: SessionFile): readonly Message[] {
  return session.history.filter((message) => message.role !== 'system');
}

async function sessionValidator() {
  const schema = JSON.parse(await readFile(join(repositoryRoot, 'schemas/chat-session/v2/chat-session.schema.json'), 'utf8')) as Record<string, unknown>;
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return { schema, validate: ajv.compile(schema) };
}

/** An executable whose run creates `<name>` in its working directory, as an argv for run_command. */
function creating(name: string): readonly string[] {
  return [process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(name)}, 'x')`];
}

// SDLC-TEST-CASE: WI-0050-10000000_TC-START-HANDOFF
test('WI-0050-10000000_TC-START-HANDOFF llm agent -c saves a new agent session and --print-chat-id hands its chat ID off as llm -c does', async () => {
  await withTemp(async (base, store) => {
    const current = join(base, 'current');
    await mkdir(current);
    const responses = [toolReply(['c1', 'list_directory', { path: '.' }]), finalReply('the answer')];
    await withFake(responses, async () => {
      const handed = await run(['agent', '-c', 'Look around.', '--print-chat-id'], current, store);
      assert.equal(handed.exitCode, 0, handed.stderr);
      const chatId = handedOff(handed.stdout);
      assert.equal(handed.stderr, 'the answer');
      assert.deepEqual(await sessionFiles(store), [`${chatId}.json`]);
      assert.equal((await readSession(store, chatId)).chatId, chatId);
    });
    const second = join(base, 'second-store');
    await withFake(responses, async () => {
      const plain = await run(['agent', '-c', 'Look around.'], current, second);
      assert.equal(plain.exitCode, 0, plain.stderr);
      assert.equal(plain.stdout, 'the answer');
      const files = await sessionFiles(second);
      assert.equal(files.length, 1);
      assert.match(files[0]!, /\.json$/u);
    });
  });
});

// SDLC-TEST-CASE: WI-0050-10000000_TC-HISTORY-TOOL-CALLS
test('WI-0050-10000000_TC-HISTORY-TOOL-CALLS the persisted history holds the assistant tool call and its tool result in order and loads again', async () => {
  await withTemp(async (base, store) => {
    const current = join(base, 'current');
    await mkdir(current);
    await writeFile(join(current, 'marker.txt'), 'here');
    await withFake([toolReply(['c1', 'list_directory', { path: '.' }]), finalReply('listed')], async () => {
      const started = await run(['agent', '-c', 'What is here?', '--print-chat-id'], current, store);
      assert.equal(started.exitCode, 0, started.stderr);
      const chatId = handedOff(started.stdout);
      const session = await readSession(store, chatId);
      const history = afterSystem(session);
      assert.equal(history.length, 4);
      assert.equal(history[0]!.role, 'user');
      assert.equal(history[1]!.role, 'assistant');
      assert.deepEqual(history[1]!.toolCalls, [{ id: 'c1', name: 'list_directory', arguments: { path: '.' } }]);
      assert.equal(history[2]!.role, 'tool');
      assert.equal(history[2]!.toolCallId, 'c1');
      assert.match(history[2]!.content ?? '', /marker\.txt/u);
      assert.equal(history[3]!.role, 'assistant');
      assert.equal(history[3]!.content, 'listed');
      assert.deepEqual(history[3]!.toolCalls, []);
      const loaded = await ChatSessionStoreFactory.createChatSessionStore({ type: 'tempFile', rootDirectory: store }).load(chatId);
      assert.ok(loaded && isAgentSession(loaded));
      assert.equal(loaded.chatId, chatId);
      assert.deepEqual(loaded.history, session.history);
    });
  });
});

// SDLC-TEST-CASE: WI-0050-10000000_TC-CONTINUE-HISTORY
test('WI-0050-10000000_TC-CONTINUE-HISTORY llm agent --continue replays the persisted history before the new prompt and extends the same session', async () => {
  await withTemp(async (base, store) => {
    const current = join(base, 'current');
    await mkdir(current);
    let chatId = '';
    let before: SessionFile | undefined;
    await withFake([toolReply(['c1', 'list_directory', { path: '.' }]), finalReply('answer one A1')], async () => {
      const started = await run(['agent', '-c', 'first prompt P1', '--print-chat-id'], current, store);
      assert.equal(started.exitCode, 0, started.stderr);
      chatId = handedOff(started.stdout);
      before = await readSession(store, chatId);
    });
    await withFake([finalReply('answer two A2')], async (fake) => {
      const continued = await run(['agent', '--continue', 'second prompt P2'], current, store, chatId);
      assert.equal(continued.exitCode, 0, continued.stderr);
      assert.equal(continued.stdout, 'answer two A2');
      const invocations = await fake.invocations();
      assert.equal(invocations.length, 1);
      const stdin = invocations[0]!.stdin;
      const positions = ['first prompt P1', '<toolCalls>', '<message role="tool" toolCallId="c1">', 'answer one A1', 'second prompt P2'].map((needle) => stdin.indexOf(needle));
      assert.ok(positions.every((position) => position >= 0), JSON.stringify(positions));
      assert.deepEqual([...positions].sort((left, right) => left - right), positions, 'the earlier conversation comes before the new prompt, in order');
      assert.match(/<toolCalls><!\[CDATA\[(.*?)\]\]><\/toolCalls>/su.exec(stdin)?.[1] ?? '', /"id":"c1"/u);
    });
    assert.deepEqual(await sessionFiles(store), [`${chatId}.json`]);
    const after = await readSession(store, chatId);
    assert.equal(after.chatId, chatId);
    assert.deepEqual(after.history.slice(0, before!.history.length), before!.history);
    const added = after.history.slice(before!.history.length);
    assert.equal(added.length, 2);
    assert.equal(added[0]!.role, 'user');
    assert.match(added[0]!.content ?? '', /second prompt P2/u);
    assert.equal(added[1]!.role, 'assistant');
    assert.equal(added[1]!.content, 'answer two A2');
    assert.deepEqual(added[1]!.toolCalls, []);
  });
});

// SDLC-TEST-CASE: WI-0050-10000000_TC-CONTINUE-MISSING
test('WI-0050-10000000_TC-CONTINUE-MISSING llm agent --continue without LLM_CHAT_ID or with an unknown chat ID is a configuration error', async () => {
  await withTemp(async (base, store) => {
    await withFake([finalReply('never asked')], async (fake) => {
      for (const chatId of [undefined, 'agent-that-was-never-saved']) {
        const result = await run(['agent', '--continue', 'Go on.'], base, store, chatId);
        assert.equal(result.exitCode, 1, String(chatId));
        assert.equal(result.stdout, '');
        assert.equal((JSON.parse(result.stderr) as { status: string }).status, 'configuration_error');
      }
      assert.deepEqual(await fake.invocations(), []);
      assert.deepEqual(await sessionFiles(store), []);
    });
  });
});

// SDLC-TEST-CASE: WI-0050-10000000_TC-RESUME-AFTER-MAX-ROUNDS
test('WI-0050-10000000_TC-RESUME-AFTER-MAX-ROUNDS runs that stop at max_rounds or on an error are saved, and a stopped session continues with its last tool result', async () => {
  await withTemp(async (base, store) => {
    const current = join(base, 'current');
    await mkdir(current);
    await writeFile(join(current, 'marker.txt'), 'here');
    let chatId = '';
    await withFake([toolReply(['c1', 'list_directory', { path: '.' }])], async () => {
      const started = await run(['agent', '-c', 'P1', '--max-rounds', '1', '--print-chat-id'], current, store);
      assert.notEqual(started.exitCode, 0);
      chatId = handedOff(started.stdout);
      assert.equal((JSON.parse(started.stderr) as { stopReason: string }).stopReason, 'max_rounds');
      const last = (await readSession(store, chatId)).history.at(-1)!;
      assert.equal(last.role, 'tool');
      assert.equal(last.toolCallId, 'c1');
      assert.match(last.content ?? '', /marker\.txt/u);
    });
    const earlier = (await readSession(store, chatId)).history;
    await withFake([toolReply(['c2', 'list_directory', { path: '.' }])], async (fake) => {
      const continued = await run(['agent', '--continue', 'P2', '--max-rounds', '1'], current, store, chatId);
      assert.notEqual(continued.exitCode, 0);
      assert.equal((JSON.parse(continued.stderr) as { stopReason: string }).stopReason, 'max_rounds');
      const invocations = await fake.invocations();
      assert.equal(invocations.length, 1);
      const stdin = invocations[0]!.stdin;
      assert.ok(stdin.indexOf('toolCallId="c1"') >= 0 && stdin.indexOf('toolCallId="c1"') < stdin.indexOf('P2'), 'the earlier tool result comes before the new prompt');
      const history = (await readSession(store, chatId)).history;
      assert.deepEqual(history.slice(0, earlier.length), earlier);
      assert.equal(history.at(-1)!.role, 'tool');
      assert.equal(history.at(-1)!.toolCallId, 'c2');
    });
    const failing = join(base, 'failing-store');
    await withFake([toolReply(['c3', 'list_directory', { path: '.' }]), failingReply], async () => {
      const failed = await run(['agent', '-c', 'P3', '--print-chat-id'], current, failing);
      assert.notEqual(failed.exitCode, 0);
      const failedId = handedOff(failed.stdout);
      assert.equal((JSON.parse(failed.stderr) as { stopReason: string }).stopReason, 'error');
      const last = (await readSession(failing, failedId)).history.at(-1)!;
      assert.equal(last.role, 'tool');
      assert.equal(last.toolCallId, 'c3');
    });
  });
});

// SDLC-TEST-CASE: WI-0050-10000000_TC-STORED-SETTINGS
test('WI-0050-10000000_TC-STORED-SETTINGS the workspace, tools and allowlist of the start are stored and reused by --continue from another directory', async () => {
  await withTemp(async (base, store) => {
    const workspace = join(base, 'workspace');
    const startDirectory = join(base, 'start');
    const otherDirectory = join(base, 'other');
    for (const directory of [workspace, startDirectory, otherDirectory]) await mkdir(directory);
    await writeFile(join(workspace, 'w-marker.txt'), 'w');
    await writeFile(join(otherDirectory, 'b-marker.txt'), 'b');
    const outside = join(base, 'outside-marker');
    const script = join(base, 'outside.sh');
    await writeFile(script, `#!/bin/sh\ntouch '${outside}'\n`);
    await chmod(script, 0o755);
    let chatId = '';
    await withFake([finalReply('started')], async () => {
      const started = await run(['agent', '-c', 'P1', '--workspace', relative(startDirectory, workspace), '--tools', 'read,list,run', '--allow-command', process.execPath, '--print-chat-id'], startDirectory, store);
      assert.equal(started.exitCode, 0, started.stderr);
      chatId = handedOff(started.stdout);
    });
    const stored = (await readSession(store, chatId)).agent;
    assert.deepEqual(stored, { workspace, tools: ['read', 'list', 'run'], allowCommands: [process.execPath] });
    const responses = [
      toolReply(['c1', 'list_directory', { path: '.' }]),
      toolReply(['c2', 'run_command', { argv: creating('created-by-exe.txt') }], ['c3', 'run_command', { argv: [script] }]),
      finalReply('continued'),
    ];
    await withFake(responses, async (fake) => {
      const continued = await run(['agent', '--continue', 'P2'], otherDirectory, store, chatId);
      assert.equal(continued.exitCode, 0, continued.stderr);
      const invocations = await fake.invocations();
      assert.equal(invocations.length, 3);
      for (const invocation of invocations) assert.deepEqual(offeredTools(invocation), ['list_directory', 'read_file', 'run_command']);
      assert.match(invocations[1]!.stdin, /w-marker\.txt/u);
      assert.doesNotMatch(invocations[1]!.stdin, /b-marker\.txt/u);
      assert.equal(await readFile(join(workspace, 'created-by-exe.txt'), 'utf8'), 'x');
      await assert.rejects(stat(join(otherDirectory, 'created-by-exe.txt')), { code: 'ENOENT' });
      await assert.rejects(stat(outside), { code: 'ENOENT' });
      assert.match(toolMessage(invocations[2]!, 'c3') ?? '', /^\{"error":/u);
    });
    assert.deepEqual((await readSession(store, chatId)).agent, stored);
  });
});

// SDLC-TEST-CASE: WI-0050-10000000_TC-USAGE-ERRORS
test('WI-0050-10000000_TC-USAGE-ERRORS invalid combinations of -c, --continue and --print-chat-id, and setting options on --continue, are usage errors', async () => {
  await withTemp(async (base, store) => {
    const systemFile = join(base, 'system.txt');
    await writeFile(systemFile, 'Be terse.');
    let chatId = '';
    await withFake([finalReply('started')], async () => {
      const started = await run(['agent', '-c', 'P1', '--print-chat-id'], base, store);
      assert.equal(started.exitCode, 0, started.stderr);
      chatId = handedOff(started.stdout);
    });
    const names = await sessionFiles(store);
    const bytes = await readFile(join(store, `${chatId}.json`), 'utf8');
    const invalid: readonly (readonly string[])[] = [
      ['agent', '-c', '--continue', 'Task.'],
      ['agent', '--print-chat-id', 'Task.'],
      ['agent', '--continue', '--print-chat-id', 'Task.'],
      ['agent', '-c'],
      ['agent', '--continue', 'Task.', '--workspace', base],
      ['agent', '--continue', 'Task.', '--tools', 'read'],
      ['agent', '--continue', 'Task.', '--allow-command', process.execPath],
      ['agent', '--continue', 'Task.', '--system', systemFile],
    ];
    await withFake([finalReply('never asked')], async (fake) => {
      for (const args of invalid) {
        const result = await run(args, base, store, chatId);
        assert.equal(result.exitCode, 2, args.join(' '));
        assert.equal(result.stdout, '', args.join(' '));
        assert.equal((JSON.parse(result.stderr) as { status: string }).status, 'input_invalid', args.join(' '));
      }
      assert.deepEqual(await fake.invocations(), []);
      assert.deepEqual(await sessionFiles(store), names);
      assert.equal(await readFile(join(store, `${chatId}.json`), 'utf8'), bytes);
    });
  });
});

// SDLC-TEST-CASE: WI-0050-10000000_TC-KIND-MISMATCH
test('WI-0050-10000000_TC-KIND-MISMATCH a chat session is not continued as an agent session, nor an agent session as a chat session', async () => {
  await withTemp(async (base, store) => {
    let chatSession = '';
    let agentSession = '';
    await withFake([chatReply('chat answer')], async () => {
      const started = await run(['-c', 'Hello.', '--print-chat-id'], base, store);
      assert.equal(started.exitCode, 0, started.stderr);
      chatSession = handedOff(started.stdout);
    });
    await withFake([finalReply('agent answer')], async () => {
      const started = await run(['agent', '-c', 'Hello.', '--print-chat-id'], base, store);
      assert.equal(started.exitCode, 0, started.stderr);
      agentSession = handedOff(started.stdout);
    });
    const chatBytes = await readFile(join(store, `${chatSession}.json`), 'utf8');
    const agentBytes = await readFile(join(store, `${agentSession}.json`), 'utf8');
    await withFake([finalReply('never asked')], async (fake) => {
      const asAgent = await run(['agent', '--continue', 'Go on.'], base, store, chatSession);
      assert.equal(asAgent.exitCode, 1);
      assert.equal(asAgent.stdout, '');
      const asAgentError = JSON.parse(asAgent.stderr) as { status: string; errors: { message: string }[] };
      assert.equal(asAgentError.status, 'configuration_error');
      assert.ok(asAgentError.errors[0]!.message.includes('llm <prompt>'), asAgentError.errors[0]!.message);
      // The refusal is a failure before the turn, so WI-0033_REQ_008 requires it to append one run record of its own.
      const runsRoot = join(base, 'runs');
      const previousRunStore = { LLM_RUN_STORE: process.env.LLM_RUN_STORE, LLM_RUN_STORE_ROOT: process.env.LLM_RUN_STORE_ROOT };
      process.env.LLM_RUN_STORE = 'jsonl';
      process.env.LLM_RUN_STORE_ROOT = runsRoot;
      let asChat: Captured;
      try {
        asChat = await run(['Go on.'], base, store, agentSession);
      } finally {
        for (const [key, value] of Object.entries(previousRunStore)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      const records: { status: string; errorCodes: string[] }[] = [];
      for await (const entry of runStoreAt(runsRoot).iterate()) records.push((entry as unknown as { record: { status: string; errorCodes: string[] } }).record);
      assert.deepEqual(records.map((record) => ({ status: record.status, errorCodes: record.errorCodes })), [{ status: 'configuration_error', errorCodes: ['CONFIGURATION_INVALID'] }]);
      assert.equal(asChat.exitCode, 1);
      assert.equal(asChat.stdout, '');
      const asChatError = JSON.parse(asChat.stderr) as { status: string; errors: { message: string }[] };
      assert.equal(asChatError.status, 'configuration_error');
      assert.ok(asChatError.errors[0]!.message.includes('llm agent --continue'), asChatError.errors[0]!.message);
      assert.deepEqual(await fake.invocations(), []);
    });
    assert.equal(await readFile(join(store, `${chatSession}.json`), 'utf8'), chatBytes);
    assert.equal(await readFile(join(store, `${agentSession}.json`), 'utf8'), agentBytes);
  });
});

// SDLC-TEST-CASE: WI-0050-10000000_TC-SESSION-SCHEMA
test('WI-0050-10000000_TC-SESSION-SCHEMA chat-session/v2 is closed and validates every agent session, while llm -c still writes chat-session/v1', async () => {
  const { schema, validate } = await sessionValidator();
  const examples = (schema.examples ?? []) as Record<string, unknown>[];
  assert.ok(examples.length > 0, 'the schema has an example');
  for (const example of examples) assert.equal(validate(example), true, JSON.stringify(validate.errors));
  assert.equal(schema.$id, SESSION_V2);

  const valid = examples[0]!;
  const required = ['schema', 'chatId', 'request', 'agent', 'history', 'updatedAt'];
  assert.deepEqual([...(schema.required as string[])].sort(), [...required].sort());
  for (const member of required) {
    const { [member]: _removed, ...incomplete } = valid;
    assert.equal(validate(incomplete), false, `a document without ${member} fails`);
  }
  const agent = valid.agent as Record<string, unknown>;
  const { workspace: _workspace, ...withoutWorkspace } = agent;
  const altered: readonly [string, Record<string, unknown>][] = [
    ['an added member', { ...valid, extra: true }],
    ['the chat-session/v1 identity', { ...valid, schema: SESSION_V1 }],
    ['an agent without workspace', { ...valid, agent: withoutWorkspace }],
    ['an agent with an added member', { ...valid, agent: { ...agent, extra: true } }],
    ['an unknown tool', { ...valid, agent: { ...agent, tools: ['shell'] } }],
  ];
  for (const [name, document] of altered) assert.equal(validate(document), false, `${name} fails`);
  for (const negative of (schema['x-negativeExamples'] ?? []) as { name: string; data: unknown }[]) assert.equal(validate(negative.data), false, negative.name);

  await withTemp(async (base, store) => {
    await withFake([finalReply('agent answer')], async () => {
      const started = await run(['agent', '-c', 'Run.', '--tools', 'read,list,run', '--allow-command', process.execPath, '--print-chat-id'], base, store);
      assert.equal(started.exitCode, 0, started.stderr);
      const written = await readSession(store, handedOff(started.stdout));
      assert.equal(validate(written), true, JSON.stringify(validate.errors));
      assert.equal(written.schema, SESSION_V2);
    });
    const chatStore = join(base, 'chat-store');
    await withFake([chatReply('chat answer')], async () => {
      const started = await run(['-c', 'Hello.', '--print-chat-id'], base, chatStore);
      assert.equal(started.exitCode, 0, started.stderr);
      const written = await readSession(chatStore, handedOff(started.stdout));
      assert.equal(written.schema, SESSION_V1);
      assert.equal('agent' in written, false);
    });
  });
});

// SDLC-TEST-CASE: WI-0050-10000000_TC-HELP-AND-DOCUMENTATION
test('WI-0050-10000000_TC-HELP-AND-DOCUMENTATION llm agent -h, README.md and SKILL.md describe agent sessions', async () => {
  await withTemp(async (base, store) => {
    await withFake([finalReply('never asked')], async (fake) => {
      const help = await run(['agent', '-h'], base, store);
      assert.equal(help.exitCode, 0);
      for (const text of ['-c', '--print-chat-id', '--continue', 'LLM_CHAT_ID']) assert.ok(help.stdout.includes(text), `the help names ${text}`);
      assert.deepEqual(await fake.invocations(), []);
    });
  });
  for (const file of ['README.md', 'SKILL.md']) {
    const text = await readFile(join(repositoryRoot, file), 'utf8');
    for (const needle of ['llm agent -c', '--print-chat-id', 'llm agent --continue', 'LLM_CHAT_ID', 'chat-session/v2']) assert.ok(text.includes(needle), `${file} describes ${needle}`);
  }
});
