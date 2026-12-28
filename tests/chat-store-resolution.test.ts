import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import { LlmFailure } from '../src/errors.js';
import { ChatSessionStoreFactory } from '../src/index.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

interface Fixture {
  readonly directory: string;
  /** The temporary HOME. */
  readonly home: string;
  /** The number of invocations of the fake claude CLI. */
  invocations(): Promise<number>;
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

/**
 * FIX-TEMP-ENVIRONMENT: a temporary HOME, working directory and chat-session root and the fake claude CLI, with none of
 * the store variables of the user, so that only the test selects a store.
 */
async function withFixture<T>(operation: (fixture: Fixture) => Promise<T>): Promise<T> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'llm-chat-store-resolution-')));
  const previousDirectory = process.cwd();
  try {
    const home = join(directory, 'home');
    const work = join(directory, 'work');
    const log = join(directory, 'invocations.jsonl');
    const responses = join(directory, 'responses.json');
    await mkdir(home);
    await mkdir(work);
    await writeFile(responses, JSON.stringify([{ stdout: { subtype: 'success', is_error: false, result: 'model text' } }]));
    const fixture: Fixture = {
      directory,
      home,
      async invocations() {
        const text = await readFile(log, 'utf8').catch(() => '');
        return text.split('\n').filter(Boolean).length;
      },
    };
    process.chdir(work);
    return await withEnvironment({
      HOME: home,
      USERPROFILE: home,
      LLM_CONFIG: undefined,
      LLM_RUN_STORE: 'jsonl',
      LLM_RUN_STORE_ROOT: join(directory, 'runs'),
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

interface Invocation {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** The records the invocation appended to its own, empty, run store. */
  readonly records: readonly { readonly status: string; readonly errorCodes: readonly string[] }[];
}

let invocationCount = 0;

async function recordsOf(root: string): Promise<Invocation['records']> {
  const files = await readdir(root).catch(() => [] as string[]);
  const records: Invocation['records'][number][] = [];
  for (const file of files.filter((name) => name.endsWith('.jsonl'))) {
    const text = await readFile(join(root, file), 'utf8');
    for (const line of text.split('\n').filter(Boolean)) records.push(JSON.parse(line) as Invocation['records'][number]);
  }
  return records;
}

/** `llm <args>` in process, against a run store of its own. */
async function runCli(fixture: Fixture, args: readonly string[]): Promise<Invocation> {
  invocationCount += 1;
  const runs = join(fixture.directory, `runs-${invocationCount}`);
  let stdout = '';
  let stderr = '';
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const originalLog = console.log;
  process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
  console.log = (...values: unknown[]) => { stdout += `${values.join(' ')}\n`; };
  let exitCode: number;
  try {
    exitCode = await withEnvironment({ LLM_RUN_STORE_ROOT: runs }, () => main(args));
  } finally {
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
    console.log = originalLog;
  }
  return { exitCode, stdout, stderr, records: await recordsOf(runs) };
}

interface ErrorObject {
  readonly status: string;
  readonly errors: readonly { readonly code: string; readonly phase: string; readonly message: string }[];
}

/** The one JSON object on stderr. */
function errorObject(invocation: Invocation): ErrorObject {
  assert.equal(invocation.stderr.trim().split('\n').length, 1, invocation.stderr);
  return JSON.parse(invocation.stderr) as ErrorObject;
}

function assertRecorded(invocation: Invocation, status: string, code: string, label: string): void {
  assert.deepEqual(invocation.records.map((record) => [record.status, record.errorCodes]), [[status, [code]]], label);
}

/** A chat-session store that cannot be resolved: exit 1, nothing on stdout, no provider call, a configuration error. */
async function assertUnresolved(fixture: Fixture, invocation: Invocation, label: string): Promise<ErrorObject> {
  assert.equal(invocation.exitCode, 1, `${label}: ${invocation.stderr}`);
  assert.equal(invocation.stdout, '', label);
  assert.equal(await fixture.invocations(), 0, `${label}: no provider call`);
  const error = errorObject(invocation);
  assert.equal(error.status, 'configuration_error', label);
  assert.deepEqual(error.errors.map((entry) => [entry.code, entry.phase]), [['CONFIGURATION_INVALID', 'configuration']], label);
  assertRecorded(invocation, 'configuration_error', 'CONFIGURATION_INVALID', label);
  return error;
}

// SDLC-TEST-CASE: WI-0082-10000000_TC-UNKNOWN-STORE-TYPE
test('WI-0082-10000000_TC-UNKNOWN-STORE-TYPE a chat-session store type that nothing resolves is a configuration error, printed and recorded', async () => {
  const invocations: ReadonlyArray<readonly [string, readonly string[], string | undefined]> = [
    ['llm -c hello', ['-c', 'hello'], undefined],
    ['llm hello', ['hello'], 'chat-1'],
  ];
  for (const [label, args, chatId] of invocations) {
    await withFixture(async (fixture) => {
      await withEnvironment({ LLM_CHAT_SESSION_STORE: 'nope', LLM_CHAT_ID: chatId }, async () => {
        const invocation = await runCli(fixture, args);
        const error = await assertUnresolved(fixture, invocation, label);
        assert.deepEqual(error, {
          status: 'configuration_error',
          errors: [{ code: 'CONFIGURATION_INVALID', phase: 'configuration', message: 'Unknown chat session store implementation: nope.' }],
        }, label);
      });
    });
  }
});

// SDLC-TEST-CASE: WI-0082-10000000_TC-OTHER-RESOLUTION-FAILURES
test('WI-0082-10000000_TC-OTHER-RESOLUTION-FAILURES a missing adapter module and a failing store factory are configuration errors, printed and recorded', async () => {
  await withFixture(async (fixture) => {
    const module = join(fixture.directory, 'absent-adapter.mjs');
    await mkdir(join(fixture.home, '.llm'));
    await writeFile(join(fixture.home, '.llm', 'config.json'), JSON.stringify({ chatSessionStore: { type: 'absent' }, storeAdapters: { absent: { module } } }));
    const invocation = await runCli(fixture, ['-c', 'hello']);
    const error = await assertUnresolved(fixture, invocation, 'missing adapter module');
    assert.ok(error.errors[0]!.message.includes(module), error.errors[0]!.message);
  });

  // The message says "identifier", which must not turn the failure into the usage error of an invalid chat identifier.
  const thrown = 'the identifier service of the store is down';
  ChatSessionStoreFactory.register('wi-0082-throwing', () => { throw new Error(thrown); });
  await withFixture(async (fixture) => {
    await withEnvironment({ LLM_CHAT_SESSION_STORE: 'wi-0082-throwing' }, async () => {
      const invocation = await runCli(fixture, ['-c', 'hello']);
      const error = await assertUnresolved(fixture, invocation, 'throwing factory');
      assert.ok(error.errors[0]!.message.includes(thrown), error.errors[0]!.message);
    });
  });
});

// SDLC-TEST-CASE: WI-0082-10000000_TC-OTHER-ERRORS-UNCHANGED
test('WI-0082-10000000_TC-OTHER-ERRORS-UNCHANGED an invalid chat identifier and a failing load of a resolved store are reported as before', async () => {
  const assertInvalid = async (fixture: Fixture, invocation: Invocation, exitCode: number, label: string): Promise<void> => {
    assert.equal(invocation.exitCode, exitCode, `${label}: ${invocation.stderr}`);
    assert.equal(invocation.stdout, '', label);
    assert.equal(await fixture.invocations(), 0, `${label}: no provider call`);
    const error = errorObject(invocation);
    assert.equal(error.status, 'input_invalid', label);
    assert.deepEqual(error.errors.map((entry) => [entry.code, entry.phase]), [['REQUEST_INVALID', 'request']], label);
    assertRecorded(invocation, 'input_invalid', 'REQUEST_INVALID', label);
  };

  await withFixture(async (fixture) => {
    await assertInvalid(fixture, await runCli(fixture, ['-c', '--chat-id', 'a/b', 'hello']), 2, 'invalid chat identifier');
  });

  // The store resolves; its load fails with the code of a configuration failure and a message that says "identifier".
  ChatSessionStoreFactory.register('wi-0082-failing-load', () => ({
    load: async () => { throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'The identifier table of the store is not configured.'); },
    save: async () => undefined,
    query: async () => [],
  }));
  await withFixture(async (fixture) => {
    await withEnvironment({ LLM_CHAT_SESSION_STORE: 'wi-0082-failing-load', LLM_CHAT_ID: 'chat-1' }, async () => {
      await assertInvalid(fixture, await runCli(fixture, ['hello']), 1, 'failing load');
    });
  });
});
