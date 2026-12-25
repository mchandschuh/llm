import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import * as root from '../src/index.js';
import type { ChatSessionStore, PersistedSession, RunRecord, RunStore, RunStoreEntry, Signal } from '../src/index.js';
import * as testing from '../src/testing.js';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));

// ---------------------------------------------------------------------------------------------
// Helpers only this file uses.
// ---------------------------------------------------------------------------------------------

/** FIX-TEMP-STORE-ROOT: run `operation` with a new temporary directory, which is removed afterwards. */
async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'llm-store-contracts-'));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function record(overrides: Record<string, unknown> = {}): RunRecord {
  return {
    schema: root.RUN_RECORD_SCHEMA,
    runId: 'run-1',
    tags: { team: 'one' },
    inputDigest: null,
    provider: 'fake',
    model: 'test/model',
    attempts: 1,
    failedAttempts: 0,
    correctionRetries: 0,
    toolRounds: 0,
    toolCalls: 0,
    stopReason: 'stop',
    startedAt: '2026-01-02T03:04:05.000Z',
    durationMs: 10,
    usage: { inputTokens: 3 },
    cost: { amount: null, currency: null, source: 'unknown' },
    status: 'success',
    schemaValid: null,
    errorCodes: [],
    ...overrides,
  } as RunRecord;
}

/** Every file under `directory`, its relative name and its bytes. */
async function snapshot(directory: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    found[path.slice(directory.length + 1)] = (await readFile(path)).toString('base64');
  }
  return found;
}

async function entries(store: RunStore): Promise<RunStoreEntry[]> {
  const found: RunStoreEntry[] = [];
  for await (const entry of store.iterate()) found.push(entry);
  return found;
}

const jsonl = (rootDirectory: string): RunStore => root.RunStoreFactory.createRunStore({ type: 'jsonl', rootDirectory });
const fileSessions = (type: 'file' | 'tempFile', rootDirectory: string): ChatSessionStore => root.ChatSessionStoreFactory.createChatSessionStore({ type, rootDirectory });

interface Case {
  readonly name: string;
  run(): Promise<void>;
}

/** The names of the cases that reject. */
async function rejected(cases: readonly Case[]): Promise<string[]> {
  const failed: string[] = [];
  for (const entry of cases) {
    try {
      await entry.run();
    } catch {
      failed.push(entry.name);
    }
  }
  return failed;
}

async function assertEveryCasePasses(cases: readonly Case[], label: string): Promise<void> {
  assert.ok(cases.length > 0, `${label}: the suite is not empty`);
  assert.equal(new Set(cases.map((entry) => entry.name)).size, cases.length, `${label}: the case names are unique`);
  for (const entry of cases) {
    assert.ok(entry.name, `${label}: every case has a name`);
    await assert.doesNotReject(entry.run(), `${label}: ${entry.name}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Repeated and conflicting appends
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0073-10000000_TC-JSONL-REPEATED-APPEND
test('WI-0073-10000000_TC-JSONL-REPEATED-APPEND a repeated append of the same record to the jsonl store stores it once', async () => {
  await withDirectory(async (directory) => {
    const store = jsonl(directory);
    const first = record();
    await store.append(first);
    const before = await snapshot(directory);
    await store.append(structuredClone(first));
    assert.deepEqual(await snapshot(directory), before);
    assert.deepEqual(await entries(store), [{ record: first }]);
  });
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-JSONL-CONFLICTING-APPEND
test('WI-0073-10000000_TC-JSONL-CONFLICTING-APPEND a different record under a stored run ID is rejected with RunRecordConflictError and nothing is written', async () => {
  await withDirectory(async (directory) => {
    const store = jsonl(directory);
    const first = record();
    await store.append(first);
    const before = await snapshot(directory);
    await assert.rejects(store.append(record({ status: 'provider_error' })), (error: unknown) => {
      assert.ok(typeof root.RunRecordConflictError === 'function', 'RunRecordConflictError is a value export of the root');
      assert.ok(error instanceof root.RunRecordConflictError, String(error));
      assert.equal(error.name, 'RunRecordConflictError');
      assert.equal(error.runId, 'run-1');
      return true;
    });
    assert.deepEqual(await snapshot(directory), before);
    assert.deepEqual(await store.read('run-1'), first);
  });
});

// ---------------------------------------------------------------------------------------------
// Interfaces without a path
// ---------------------------------------------------------------------------------------------

const STORE_TYPES = [
  'RunStore', 'RunStoreEntry', 'InvalidRunRecordLine', 'RunStoreTimeRange', 'RunStorePruneOptions', 'RunStorePruneResult', 'RunStoreConfig',
  'ChatSessionStore', 'ChatSessionStoreConfig', 'ChatSessionTimeRange',
];

// SDLC-TEST-CASE: WI-0073-10000000_TC-INTERFACE-TYPES-HOLD-NO-PATH
test('WI-0073-10000000_TC-INTERFACE-TYPES-HOLD-NO-PATH the declared store interface types hold no path and no line number', async () => {
  await withDirectory(async (declarations) => {
    const config = ts.readConfigFile(join(repositoryRoot, 'tsconfig.json'), ts.sys.readFile);
    const { options, fileNames } = ts.parseJsonConfigFileContent(config.config, ts.sys, repositoryRoot);
    const emitted = ts.createProgram(fileNames, { ...options, emitDeclarationOnly: true, declarationMap: false, outDir: declarations }).emit();
    assert.equal(emitted.emitSkipped, false);

    const found = new Map<string, ts.Node>();
    for (const file of ['run-store.d.ts', 'chat-session-store.d.ts']) {
      const source = ts.createSourceFile(file, await readFile(join(declarations, file), 'utf8'), ts.ScriptTarget.Latest, true);
      for (const statement of source.statements) {
        if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) found.set(statement.name.text, statement);
      }
    }
    /** Every member the declaration declares, nested object types included, as `name: type`. */
    const members = (declaration: ts.Node): { readonly name: string; readonly type: string }[] => {
      const result: { name: string; type: string }[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isPropertySignature(node) || ts.isMethodSignature(node)) result.push({ name: node.name.getText(), type: node.type?.getText() ?? '' });
        ts.forEachChild(node, visit);
      };
      visit(declaration);
      return result;
    };
    for (const name of STORE_TYPES) {
      const declaration = found.get(name);
      assert.ok(declaration, `${name} is declared`);
      for (const member of members(declaration)) assert.doesNotMatch(member.name, /file|line|path|directory/iu, `${name}.${member.name}`);
    }
    assert.deepEqual(members(found.get('InvalidRunRecordLine')!), [{ name: 'location', type: 'string' }, { name: 'reason', type: 'string' }]);
    assert.deepEqual(members(found.get('ChatSessionStore')!).filter((member) => member.name === 'save'), [{ name: 'save', type: 'Promise<void>' }]);
  });
});

// SDLC-TEST-CASE: WI-0073-10000000_TC-JSONL-LOCATION-AND-SAVE
test('WI-0073-10000000_TC-JSONL-LOCATION-AND-SAVE the jsonl store reports an invalid line by location, and saving a session resolves no value', async () => {
  await withDirectory(async (directory) => {
    const day = join(directory, '2026-01-02.jsonl');
    await writeFile(day, `${JSON.stringify(record())}\nnot a record\n`);
    const invalid = (await entries(jsonl(directory))).flatMap((entry) => ('invalid' in entry ? [entry.invalid] : []));
    assert.equal(invalid.length, 1);
    assert.deepEqual(Object.keys(invalid[0]!).sort(), ['location', 'reason']);
    assert.equal(invalid[0]!.location, `${day}:2`);

    for (const type of ['file', 'tempFile'] as const) {
      const store = fileSessions(type, join(directory, type));
      const history = [{ role: 'user' as const, content: 'hello' }];
      const saved: unknown = await store.save({ chatId: 'chat-1', request: { schema: root.REQUEST_SCHEMA, task: 'hello', systemPrompt: 'Be brief.' }, history });
      assert.equal(saved, undefined, type);
      const loaded = await store.load('chat-1');
      assert.equal(loaded?.chatId, 'chat-1', type);
      assert.deepEqual(loaded?.history, history, type);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Conformance suites
// ---------------------------------------------------------------------------------------------

const ROOTLESS_NAMES = ['runStoreConformance', 'chatSessionStoreConformance', 'createMemoryRunStore', 'createMemoryChatSessionStore'];

// SDLC-TEST-CASE: WI-0073-10000000_TC-CONFORMANCE-BUILT-INS-PASS
test('WI-0073-10000000_TC-CONFORMANCE-BUILT-INS-PASS the built-in and in-memory stores pass their conformance suites', async () => {
  await withDirectory(async (directory) => {
    let count = 0;
    const next = (): string => join(directory, String(count += 1));
    await assertEveryCasePasses(testing.runStoreConformance(() => jsonl(next())), 'jsonl');
    await assertEveryCasePasses(testing.runStoreConformance(() => testing.createMemoryRunStore()), 'in-memory run store');
    await assertEveryCasePasses(testing.runStoreConformance(async () => {
      const full = testing.createMemoryRunStore();
      return { append: (value) => full.append(value), read: (runId) => full.read(runId), iterate: (range) => full.iterate(range) };
    }), 'run store with the three required methods');
    for (const type of ['file', 'tempFile'] as const) await assertEveryCasePasses(testing.chatSessionStoreConformance(() => fileSessions(type, next())), type);

    const memory = testing.createMemoryRunStore();
    for (const method of ['appendSignal', 'readSignals', 'prune'] as const) assert.equal(typeof memory[method], 'function', method);

    const work = join(directory, 'work');
    await mkdir(work);
    const previous = process.cwd();
    process.chdir(work);
    try {
      await assertEveryCasePasses(testing.chatSessionStoreConformance(() => testing.createMemoryChatSessionStore()), 'in-memory chat-session store');
      await memory.append(record());
      await memory.appendSignal!({ schema: root.SIGNAL_SCHEMA, runId: 'run-1', metric: 'quality', value: 1, source: 'consumer', recordedAt: '2026-01-02T03:04:05.000Z' });
      assert.equal(existsSync(join(work, 'run-1.json')), false);
      assert.deepEqual(await readdir(work), [], 'the in-memory stores write no file');
    } finally {
      process.chdir(previous);
    }
    for (const name of ROOTLESS_NAMES) {
      assert.equal(typeof (testing as Record<string, unknown>)[name], 'function', `llm/testing exports ${name}`);
      assert.equal(name in root, false, `the root does not export ${name}`);
    }
  });
});

/** FIX-BROKEN-STORES: each breaks one rule of the run-store suite over an in-memory store and keeps the others. */
const BROKEN_RUN_STORES: ReadonlyArray<readonly [string, () => RunStore]> = [
  ['R1', () => {
    const store = testing.createMemoryRunStore();
    return { ...store, read: async () => undefined };
  }],
  ['R2', () => {
    const store = testing.createMemoryRunStore();
    const invalid: RunRecord[] = [];
    return {
      ...store,
      append: async (value) => {
        try {
          await store.append(value);
        } catch (error) {
          if (error instanceof Error && error.name === 'RunRecordConflictError') throw error;
          invalid.push(value);
        }
      },
      read: async (runId) => invalid.find((entry) => entry.runId === runId) ?? store.read(runId),
      async *iterate(range) {
        yield* store.iterate(range);
        for (const value of invalid) yield { record: value };
      },
    };
  }],
  ['R3', () => {
    const store = testing.createMemoryRunStore();
    return { ...store, iterate: () => store.iterate() };
  }],
  ['R4', () => {
    const store = testing.createMemoryRunStore();
    const repeats: RunRecord[] = [];
    return {
      ...store,
      append: async (value) => {
        if (await store.read(value.runId)) {
          await store.append(value);
          repeats.push(value);
        } else await store.append(value);
      },
      async *iterate(range) {
        yield* store.iterate(range);
        for (const value of repeats) yield { record: value };
      },
    };
  }],
  ['R5', () => {
    const store = testing.createMemoryRunStore();
    return {
      ...store,
      append: async (value) => {
        try {
          await store.append(value);
        } catch (error) {
          if (!(error instanceof Error && error.name === 'RunRecordConflictError')) throw error;
        }
      },
    };
  }],
  ['R6', () => {
    const store = testing.createMemoryRunStore();
    return { ...store, readSignals: async (runId: string): Promise<readonly Signal[]> => [...await store.readSignals!(runId)].reverse() };
  }],
  ['R7', () => {
    const store = testing.createMemoryRunStore();
    return { ...store, prune: (cutoff: Date) => store.prune!(cutoff) };
  }],
];

// SDLC-TEST-CASE: WI-0073-10000000_TC-CONFORMANCE-REJECTS-BROKEN-RUN-STORES
test('WI-0073-10000000_TC-CONFORMANCE-REJECTS-BROKEN-RUN-STORES the run-store suite fails a store that breaks one of its rules', async () => {
  for (const [rule, broken] of BROKEN_RUN_STORES) {
    const failed = await rejected(testing.runStoreConformance(broken));
    assert.ok(failed.length > 0, `a store that breaks ${rule} must fail a case`);
    assert.ok(failed.some((name) => name.startsWith(`${rule} `)), `a case of ${rule} fails: ${failed.join('; ')}`);
  }
});

/** FIX-BROKEN-STORES: each breaks one rule of the chat-session suite over an in-memory store and keeps the others. */
const BROKEN_SESSION_STORES: ReadonlyArray<readonly [string, () => ChatSessionStore]> = [
  ['S1', () => {
    const store = testing.createMemoryChatSessionStore();
    return {
      ...store,
      load: async (chatId) => {
        const session = await store.load(chatId);
        return session && 'agent' in session ? undefined : session;
      },
    };
  }],
  ['S2', () => {
    const store = testing.createMemoryChatSessionStore();
    return {
      ...store,
      save: async (session) => {
        await store.save(session);
        return `/sessions/${session.chatId}.json` as unknown as void;
      },
    };
  }],
  ['S3', () => {
    const store = testing.createMemoryChatSessionStore();
    return {
      ...store,
      save: async (session) => {
        if (await store.load(session.chatId) === undefined) await store.save(session);
      },
    };
  }],
  ['S4', () => {
    const store = testing.createMemoryChatSessionStore();
    return { ...store, query: () => store.query() };
  }],
  ['S5', () => {
    const store = testing.createMemoryChatSessionStore();
    const credentials = new Map<string, unknown>();
    return {
      ...store,
      save: async (session) => {
        credentials.set(session.chatId, session.request.credentials);
        await store.save(session);
      },
      load: async (chatId) => {
        const session = await store.load(chatId);
        const saved = credentials.get(chatId);
        return session && saved ? { ...session, request: { ...session.request, credentials: saved } } as PersistedSession : session;
      },
    };
  }],
];

// SDLC-TEST-CASE: WI-0073-10000000_TC-CONFORMANCE-REJECTS-BROKEN-SESSION-STORES
test('WI-0073-10000000_TC-CONFORMANCE-REJECTS-BROKEN-SESSION-STORES the chat-session suite fails a store that breaks one of its rules', async () => {
  for (const [rule, broken] of BROKEN_SESSION_STORES) {
    const failed = await rejected(testing.chatSessionStoreConformance(broken));
    assert.ok(failed.length > 0, `a store that breaks ${rule} must fail a case`);
    assert.ok(failed.some((name) => name.startsWith(`${rule} `)), `a case of ${rule} fails: ${failed.join('; ')}`);
  }
});

// ---------------------------------------------------------------------------------------------
// Documentation
// ---------------------------------------------------------------------------------------------

/** The text of the section `heading` of a README, up to the next heading of the same or a higher level. */
function section(markdown: string, marker: string, heading: string): string {
  const start = markdown.indexOf(`\n${marker} ${heading}\n`);
  assert.notEqual(start, -1, `missing section: ${marker} ${heading}`);
  const rest = markdown.slice(start + 1);
  const next = new RegExp(`\\n#{2,${marker.length}} `, 'u').exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

/** The backticked names in the list items of a subsection. */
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

// SDLC-TEST-CASE: WI-0073-10000000_TC-DOCUMENTATION
test('WI-0073-10000000_TC-DOCUMENTATION the documentation describes the replaceable stores as implemented', async () => {
  const files = ['README.md', 'SKILL.md'];
  const docs = join(repositoryRoot, 'docs');
  if (existsSync(docs)) {
    for (const entry of await readdir(docs, { withFileTypes: true, recursive: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) files.push(join(entry.parentPath, entry.name).slice(repositoryRoot.length));
    }
  }
  const texts = await Promise.all(files.map((file) => readFile(join(repositoryRoot, file), 'utf8')));
  const documents = texts.map((text) => text.replace(/\s+/gu, ' '));
  const some = (...parts: readonly string[]): boolean => documents.some((document) => parts.every((part) => document.includes(part)));
  for (const name of [
    'storeAdapters', 'createRunStore', 'createChatSessionStore', 'resolveRunStore', 'resolveChatSessionStore', 'RunRecordConflictError',
    ...ROOTLESS_NAMES, '{ invalid: { location, reason } }',
  ]) assert.ok(some(name), `the documentation holds ${name}`);
  assert.ok(some('A storeAdapters member in the configuration of the working directory is never read.'));
  assert.ok(some('llm sets no time limit of its own on this read.', 'Aborting the signal of the call ends the wait without a provider call.'));
  assert.equal(some('{ invalid: { file, line, reason } }'), false, 'the replaced entry shape is not described');

  const api = documents.map((_document, index) => texts[index]!).find((text) => text.includes('\n## Library API\n'));
  assert.ok(api, 'a document holds the Library API');
  const library = section(api, '##', 'Library API');
  const stable = listedNames(section(library.startsWith('\n') ? library : `\n${library}`, '###', 'Stable exports'));
  const experimental = listedNames(section(library, '###', 'Experimental exports'));
  for (const name of ['resolveRunStore', 'resolveChatSessionStore', 'RunRecordConflictError']) assert.ok(experimental.includes(name), `${name} is experimental`);
  assert.ok(library.includes('](docs/library.md#testing-exports)'), 'the Library API links its testing exports');
  const testingExports = section(await readFile(join(repositoryRoot, 'docs/library.md'), 'utf8'), '##', 'Testing exports');
  for (const name of ROOTLESS_NAMES) {
    assert.ok(testingExports.includes(`\`${name}\``), `the testing exports list ${name}`);
    assert.equal([...stable, ...experimental].includes(name), false, `${name} is in neither root tier`);
  }
});
