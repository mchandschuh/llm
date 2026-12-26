import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

/** The reply of the fake claude CLI: one final answer in the first round, so the run is one round. */
const AGENT_REPLY = { subtype: 'success', is_error: false, structured_output: { decision: 'stop', output: 'done' } };

/**
 * A store adapter module of its own in `directory`. Its run store appends every record it receives, one JSON line each,
 * to `records.jsonl` beside the module, so that the test reads the records the adapter holds from the file system.
 * Its chat-session store keeps the sessions in memory: the run only saves one.
 */
async function adapterModule(directory: string): Promise<{ readonly module: string; readonly records: string }> {
  const module = join(directory, 'probe-store-adapter.mjs');
  const records = join(directory, 'records.jsonl');
  await writeFile(module, `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const records = ${JSON.stringify(records)};
const all = () => (existsSync(records) ? readFileSync(records, 'utf8').split('\\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const sessions = new Map();
export function createRunStore() {
  return {
    async append(record) { if (!all().some((entry) => entry.runId === record.runId)) appendFileSync(records, JSON.stringify(record) + '\\n'); },
    async read(runId) { return all().find((entry) => entry.runId === runId); },
    async *iterate() { for (const record of all()) yield { record }; },
    async appendSignal() {},
    async readSignals() { return []; },
    async prune() { return { records: 0, signals: 0 }; },
  };
}
export function createChatSessionStore() {
  return {
    async load(chatId) { return structuredClone(sessions.get(chatId)); },
    async save(session) { sessions.set(session.chatId, structuredClone(session)); },
    async query() { return [...sessions.keys()].sort(); },
  };
}
`);
  return { module, records };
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

/** The records a store adapter holds, read from the file its module writes. */
async function adapterRecords(file: string): Promise<{ runId: string; parentRunId?: string; aggregatesChildRuns?: true }[]> {
  if (!existsSync(file)) return [];
  const text = await readFile(file, 'utf8');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

// ---------------------------------------------------------------------------------------------
// The test
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0081-10000000_TC-AGENT-ADAPTER-LINKS
test('WI-0081-10000000_TC-AGENT-ADAPTER-LINKS llm agent -c leaves an aggregating record and a linked child record in the configured store adapter', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'llm-agent-adapter-links-')));
  const previousDirectory = process.cwd();
  try {
    const home = join(directory, 'home');
    const work = join(directory, 'work');
    const workspace = join(directory, 'workspace');
    const responses = join(directory, 'responses.json');
    await mkdir(home);
    await mkdir(work);
    await mkdir(workspace);
    const adapter = await adapterModule(directory);
    await mkdir(join(home, '.llm'), { recursive: true });
    await writeFile(join(home, '.llm', 'config.json'), JSON.stringify({
      runStore: { type: 'probe' },
      chatSessionStore: { type: 'probe' },
      storeAdapters: { probe: { module: adapter.module } },
    }));
    await writeFile(responses, JSON.stringify([{ stdout: AGENT_REPLY }]));
    process.chdir(work);

    const result = await withEnvironment({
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
      FAKE_CLAUDE_LOG: undefined,
    }, async () => {
      let stdout = '';
      let stderr = '';
      const originalStdout = process.stdout.write.bind(process.stdout);
      const originalStderr = process.stderr.write.bind(process.stderr);
      process.stdout.write = ((chunk: string | Uint8Array) => { stdout += String(chunk); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => { stderr += String(chunk); return true; }) as typeof process.stderr.write;
      try {
        const exitCode = await main(['agent', '-c', 'hello', '--workspace', workspace]);
        return { exitCode, stdout, stderr };
      } finally {
        process.stdout.write = originalStdout;
        process.stderr.write = originalStderr;
      }
    });
    assert.equal(result.exitCode, 0, result.stderr);

    const records = await adapterRecords(adapter.records);
    assert.ok(records.length > 0, 'the store adapter received the records of the run');
    const aggregating = records.filter((record) => record.aggregatesChildRuns === true);
    assert.ok(aggregating.length > 0, `the store adapter holds no record with aggregatesChildRuns: true; it holds ${JSON.stringify(records.map((record) => ({ runId: record.runId, aggregatesChildRuns: record.aggregatesChildRuns ?? false, parentRunId: record.parentRunId ?? null })))}`);
    const linked = aggregating.filter((record) => records.some((child) => child.parentRunId === record.runId));
    assert.ok(linked.length > 0, `no record with aggregatesChildRuns: true has a record whose parentRunId is its runId; the store adapter holds ${JSON.stringify(records.map((record) => ({ runId: record.runId, aggregatesChildRuns: record.aggregatesChildRuns ?? false, parentRunId: record.parentRunId ?? null })))}`);
  } finally {
    process.chdir(previousDirectory);
    await rm(directory, { recursive: true, force: true });
  }
});
