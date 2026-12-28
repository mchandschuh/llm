import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import * as root from '../src/index.js';
import type { AgentSessionToPersist, ChatSessionStore, ChatSessionToPersist } from '../src/index.js';
import * as testing from '../src/testing.js';
import type { HeldOperation, WriterReport, WriterTask } from './fixtures/chat-session-writer.js';

const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const writerPath = fileURLToPath(new URL('./fixtures/chat-session-writer.ts', import.meta.url));

// ---------------------------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------------------------

async function withDirectory<T>(operation: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'llm-session-conflict-'));
  try {
    return await operation(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const fileStore = (type: 'file' | 'tempFile', rootDirectory: string): ChatSessionStore => root.ChatSessionStoreFactory.createChatSessionStore({ type, rootDirectory });

interface NamedStore {
  readonly label: string;
  readonly store: ChatSessionStore;
  readonly rootDirectory?: string;
}

/** FIX-STORES: the two file-backed stores over directories of their own, and the in-memory store. */
function threeStores(directory: string): NamedStore[] {
  const fileBacked = (['file', 'tempFile'] as const).map((type) => ({ label: type, store: fileStore(type, join(directory, type)), rootDirectory: join(directory, type) }));
  return [...fileBacked, { label: 'in-memory', store: testing.createMemoryChatSessionStore() }];
}

function chat(chatId: string, ...turns: string[]): ChatSessionToPersist {
  return {
    chatId,
    request: { schema: root.REQUEST_SCHEMA, task: 'Say hello.', systemPrompt: 'Be brief.' },
    history: turns.map((content) => ({ role: 'user' as const, content })),
  };
}

function agent(chatId: string, ...turns: string[]): AgentSessionToPersist {
  return { ...chat(chatId, ...turns), agent: { workspace: '/nowhere/workspace', tools: ['read'], allowCommands: [] } };
}

async function historyOf(store: ChatSessionStore, chatId: string): Promise<readonly unknown[] | undefined> {
  return (await store.load(chatId))?.history.map((message) => message.content);
}

async function assertConflict(save: Promise<void>, chatId: string, reason: 'changed' | 'exists', label: string): Promise<Error> {
  let found: Error | undefined;
  await assert.rejects(save, (error: unknown) => {
    assert.equal(typeof root.ChatSessionConflictError, 'function', 'ChatSessionConflictError is a value export of the root');
    assert.ok(error instanceof root.ChatSessionConflictError, `${label}: ${String(error)}`);
    assert.equal(error.name, 'ChatSessionConflictError', label);
    assert.equal(error.chatId, chatId, label);
    assert.equal(error.reason, reason, label);
    found = error;
    return true;
  }, label);
  return found!;
}

// ---------------------------------------------------------------------------------------------
// Writer processes
// ---------------------------------------------------------------------------------------------

interface Writer {
  readonly child: ChildProcess;
  readonly ended: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly report?: WriterReport; readonly stderr: string }>;
}

/** FIX-WRITER-PROCESSES: start a child of tests/fixtures/chat-session-writer.ts; `children` collects it for the teardown. */
function startWriter(task: WriterTask, home: string, children: Set<ChildProcess>): Writer {
  const child = spawn(process.execPath, ['--import', 'tsx', writerPath, JSON.stringify(task)], {
    cwd: repositoryRoot, env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr!.on('data', (chunk) => { stderr += String(chunk); });
  const ended = new Promise<Awaited<Writer['ended']>>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => {
      children.delete(child);
      resolve({ code, signal, stderr, ...(stdout ? { report: JSON.parse(stdout) as WriterReport } : {}) });
    });
  });
  return { child, ended };
}

/** Run `operation` with a temporary directory; every child it left is ended before the directory is removed. */
async function withWriters<T>(operation: (directory: string, children: Set<ChildProcess>) => Promise<T>): Promise<T> {
  return withDirectory(async (directory) => {
    const children = new Set<ChildProcess>();
    try {
      return await operation(directory, children);
    } finally {
      await Promise.all([...children].map((child) => new Promise((resolve) => {
        child.once('close', resolve);
        child.kill('SIGKILL');
      })));
    }
  });
}

/** Whether `path` appears before `writer` ends. */
async function appears(path: string, writer: Writer): Promise<boolean> {
  let ended = false;
  void writer.ended.then(() => { ended = true; });
  while (!existsSync(path)) {
    if (ended) return existsSync(path);
    await delay(5);
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// The conditional save and the creation
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0085-10000000_TC-CONDITIONAL-SAVE
test('WI-0085-10000000_TC-CONDITIONAL-SAVE a conditional save from an outdated session is refused and the stored session stays', async () => {
  await withDirectory(async (directory) => {
    const credentials = { apiKey: 'conflict-secret-api-key' };
    for (const { label, store, rootDirectory } of threeStores(directory)) {
      for (const [kind, session, schema] of [['chat', chat, 'v1'], ['agent', agent, 'v2']] as const) {
        for (const between of ['saveIfUnchanged', 'save'] as const) {
          const chatId = `${kind}-${between}`;
          const where = `${label}, ${kind} session, ${between} in between`;
          await store.save(session(chatId, 'zero'));
          const first = await store.load(chatId);
          const second = await store.load(chatId);
          const next = session(chatId, 'zero', 'A');
          const withCredentials = { ...next, request: { ...next.request, credentials } };
          const resolved: unknown = between === 'save' ? await store.save(withCredentials) : await store.saveIfUnchanged!(withCredentials, first);
          assert.equal(resolved, undefined, where);
          const stored = await store.load(chatId);
          assert.deepEqual(stored!.history.map((message) => message.content), ['zero', 'A'], where);
          assert.equal(stored!.schema, `https://schemas.handschuh.dev/llm/chat-session/${schema}`, where);
          assert.equal(stored!.request.credentials, undefined, where);
          assert.doesNotMatch(JSON.stringify(stored), /conflict-secret/u, where);
          const error = await assertConflict(store.saveIfUnchanged!(session(chatId, 'zero', 'B'), second), chatId, 'changed', where);
          if (rootDirectory !== undefined) assert.ok(!error.message.includes(rootDirectory), `${where}: ${error.message}`);
          assert.deepEqual(await store.load(chatId), stored, where);
          // What was loaded after the save in between can be saved.
          await store.saveIfUnchanged!(session(chatId, 'zero', 'A', 'B'), stored);
          assert.deepEqual(await historyOf(store, chatId), ['zero', 'A', 'B'], where);
        }
      }
      if (rootDirectory !== undefined) {
        assert.deepEqual((await readdir(rootDirectory)).sort(), ['agent-save.json', 'agent-saveIfUnchanged.json', 'chat-save.json', 'chat-saveIfUnchanged.json'], label);
      }
    }
  });
});

// SDLC-TEST-CASE: WI-0085-10000000_TC-SAME-UPDATED-AT
test('WI-0085-10000000_TC-SAME-UPDATED-AT a replaced session is noticed when its updatedAt is the same', async () => {
  await withDirectory(async (directory) => {
    mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-02T03:04:05.000Z') });
    try {
      for (const { label, store } of threeStores(directory)) {
        await store.save(chat('still', 'zero'));
        const first = await store.load('still');
        const second = await store.load('still');
        await store.saveIfUnchanged!(chat('still', 'zero', 'A'), first);
        const stored = await store.load('still');
        assert.equal(stored!.updatedAt, first!.updatedAt, label);
        await assertConflict(store.saveIfUnchanged!(chat('still', 'zero', 'B'), second), 'still', 'changed', label);
        assert.deepEqual(await historyOf(store, 'still'), ['zero', 'A'], label);
      }
    } finally {
      mock.timers.reset();
    }
  });
});

// SDLC-TEST-CASE: WI-0085-10000000_TC-CREATE-ONLY
test('WI-0085-10000000_TC-CREATE-ONLY a session is created only under an unused chat ID', async () => {
  await withDirectory(async (directory) => {
    for (const { label, store } of threeStores(directory)) {
      assert.equal(await store.saveIfUnchanged!(chat('new', 'first'), undefined), undefined, label);
      const created = await store.load('new');
      assert.deepEqual(created!.history.map((message) => message.content), ['first'], label);
      await assertConflict(store.saveIfUnchanged!(chat('new', 'second'), undefined), 'new', 'exists', label);
      assert.deepEqual(await store.load('new'), created, label);
      // A loaded session is no longer the stored one when the chat ID holds nothing.
      await assertConflict(store.saveIfUnchanged!(chat('gone', 'third'), { ...created!, chatId: 'gone' }), 'gone', 'changed', label);
      assert.equal(await store.load('gone'), undefined, label);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// One step among all writers
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0085-10000000_TC-WRITERS-IN-PROCESSES
test('WI-0085-10000000_TC-WRITERS-IN-PROCESSES conditional writers in four processes lose no turn', { timeout: 120_000 }, async () => {
  await withWriters(async (directory, children) => {
    const rootDirectory = join(directory, 'root');
    const control = join(directory, 'control');
    await mkdir(control);
    const names = ['a', 'b', 'c', 'd'];
    const writers = names.map((writer) => startWriter({ mode: 'turns', rootDirectory, chatId: 'shared', control, writer, turns: 50 }, directory, children));
    for (const [index, writer] of writers.entries()) assert.ok(await appears(join(control, `ready-${names[index]}`), writer), 'the writer is ready');
    await writeFile(join(control, 'go'), '');
    for (const writer of writers) {
      const ended = await writer.ended;
      assert.equal(ended.code, 0, ended.stderr);
    }
    const history = await historyOf(fileStore('tempFile', rootDirectory), 'shared');
    assert.deepEqual([...history!].sort(), names.flatMap((name) => Array.from({ length: 50 }, (_value, turn) => `${name}-${turn}`)).sort());
    assert.deepEqual(await readdir(rootDirectory), ['shared.json']);
  });
});

/** The three variants of a held writer: the call of the child, and the call the test process starts meanwhile. */
const VARIANTS = [
  { name: 'save against a held conditional save', childCall: 'saveIfUnchanged', other: 'save', seeded: true },
  { name: 'two conditional saves', childCall: 'saveIfUnchanged', other: 'saveIfUnchanged', seeded: true },
  { name: 'two creations', childCall: 'create', other: 'create', seeded: false },
] as const;

// SDLC-TEST-CASE: WI-0085-10000000_TC-HELD-WRITER
test('WI-0085-10000000_TC-HELD-WRITER a conditional writer held at any file operation replaces no session it did not see', { timeout: 180_000 }, async () => {
  await withWriters(async (directory, children) => {
    let runs = 0;
    /** Hold the child before its operation `at`; undefined when its call ended without being held. */
    const round = async (variant: typeof VARIANTS[number], at: number | 'replace', releaseAfter: number): Promise<HeldOperation | undefined> => {
      const work = join(directory, `run-${runs += 1}`);
      const rootDirectory = join(work, 'root');
      const control = join(work, 'control');
      await mkdir(control, { recursive: true });
      const store = fileStore('tempFile', rootDirectory);
      if (variant.seeded) await store.save(chat('held', 'zero'));
      const writer = startWriter({ mode: 'call', rootDirectory, chatId: 'held', control, call: variant.childCall, action: 'hold', at }, directory, children);
      const label = `${variant.name}, held at ${at}`;
      if (!await appears(join(control, 'held'), writer)) {
        const ended = await writer.ended;
        assert.equal(ended.code, 0, `${label}: ${ended.stderr}`);
        assert.equal(ended.report?.outcome, 'resolved', label);
        return undefined;
      }
      const held = JSON.parse(await readFile(join(control, 'held'), 'utf8')) as HeldOperation;
      const loaded = await store.load('held');
      const session = chat('held', 'parent');
      const call = variant.other === 'save' ? store.save(session) : store.saveIfUnchanged!(session, variant.other === 'create' ? undefined : loaded);
      const settled = call.then(() => ({ error: undefined }), (error: unknown) => ({ error }));
      await Promise.race([settled, delay(releaseAfter, undefined, { ref: false })]);
      await writeFile(join(control, 'go'), '');
      const [ended, mine] = await Promise.all([writer.ended, settled]);
      assert.equal(ended.code, 0, `${label}: ${ended.stderr}`);
      const theirs = ended.report!;
      const reason = variant.childCall === 'create' ? 'exists' : 'changed';
      if (theirs.outcome === 'rejected') assert.deepEqual([theirs.name, theirs.reason], ['ChatSessionConflictError', reason], `${label}: ${theirs.message}`);
      if (variant.other === 'save') {
        assert.equal(mine.error, undefined, label);
        assert.deepEqual(await historyOf(store, 'held'), ['parent'], label);
      } else {
        assert.equal([mine.error === undefined, theirs.outcome === 'resolved'].filter(Boolean).length, 1, `${label}: exactly one call resolves`);
        if (mine.error !== undefined) await assertConflict(Promise.reject(mine.error), 'held', reason, label);
        assert.deepEqual(await historyOf(store, 'held'), [mine.error === undefined ? 'parent' : 'child'], label);
      }
      assert.deepEqual(await readdir(rootDirectory), ['held.json'], label);
      return held;
    };

    await Promise.all(VARIANTS.map(async (variant) => {
      const holds: HeldOperation[] = [];
      for (let at = 1; ; at += 1) {
        assert.ok(at < 100, `${variant.name}: the call ends`);
        const held = await round(variant, at, 300);
        if (held === undefined) break;
        holds.push(held);
      }
      assert.ok(holds.some((held) => !held.checked), `${variant.name}: held before the check`);
      assert.ok(holds.some((held) => held.checked), `${variant.name}: held after the check`);
      // The long hold: longer than the store watches the file of a writer whose process runs.
      const long = await round(variant, 'replace', 30_000);
      assert.equal(long?.replacement, true, `${variant.name}: held at the replacement`);
    }));
  });
});

// SDLC-TEST-CASE: WI-0085-10000000_TC-HELD-SAVE
test('WI-0085-10000000_TC-HELD-SAVE a conditional save replaces nothing that a save under way stored after its check', { timeout: 180_000 }, async () => {
  await withWriters(async (directory, children) => {
    let runs = 0;
    /** Start a child that saves over a session of its own root, held before its operation `at`. */
    const holding = async (at: number | 'replace', call: 'save' | 'saveIfUnchanged', rootDirectory: string) => {
      const control = join(directory, `control-${runs += 1}`);
      await mkdir(control);
      const writer = startWriter({ mode: 'call', rootDirectory, chatId: 'held', control, call, action: 'hold', at }, directory, children);
      const held = await appears(join(control, 'held'), writer)
        ? JSON.parse(await readFile(join(control, 'held'), 'utf8')) as HeldOperation
        : undefined;
      return { writer, held, release: () => writeFile(join(control, 'go'), '') };
    };
    const newRoot = async (): Promise<string> => {
      const rootDirectory = join(directory, `root-${runs += 1}`);
      await fileStore('tempFile', rootDirectory).save(chat('held', 'zero'));
      return rootDirectory;
    };

    // The file operations of a conditional save that meets no other writer.
    let operations = 0;
    while ((await holding(operations + 1, 'saveIfUnchanged', await newRoot()).then(async (round) => {
      if (round.held) await round.release();
      assert.equal((await round.writer.ended).code, 0);
      return round.held;
    })) !== undefined) assert.ok((operations += 1) < 100, 'the call ends');
    assert.ok(operations > 0, 'the call has file operations');

    for (let at = 1; at <= operations; at += 1) {
      const rootDirectory = await newRoot();
      const label = `the conditional save held at ${at}`;
      const plain = await holding('replace', 'save', rootDirectory);
      assert.equal(plain.held?.replacement, true, `${label}: the save is held at the replacement`);
      const conditional = await holding(at, 'saveIfUnchanged', rootDirectory);
      assert.ok(conditional.held, `${label}: held`);
      // The save without a condition ends first, while the conditional one stays where it is.
      await plain.release();
      const saved = await plain.writer.ended;
      assert.equal(saved.code, 0, `${label}: ${saved.stderr}`);
      assert.equal(saved.report?.outcome, 'resolved', label);
      await conditional.release();
      const ended = await conditional.writer.ended;
      assert.equal(ended.code, 0, `${label}: ${ended.stderr}`);
      const report = ended.report!;
      assert.deepEqual(report.outcome === 'rejected' ? [report.name, report.reason] : report.outcome, ['ChatSessionConflictError', 'changed'], label);
      assert.deepEqual(await readdir(rootDirectory), ['held.json'], label);
    }
  });
});

// SDLC-TEST-CASE: WI-0085-10000000_TC-KILLED-WRITER
test('WI-0085-10000000_TC-KILLED-WRITER a writer killed during a save blocks no later save', { timeout: 120_000 }, async () => {
  await withWriters(async (directory, children) => {
    let runs = 0;
    await Promise.all((['save', 'saveIfUnchanged', 'create'] as const).map(async (call) => {
      const found = new Set<'before' | 'after'>();
      /** Kill the child before its operation `at`; false when the call has fewer operations. */
      const round = async (at: number | 'after'): Promise<boolean> => {
        const work = join(directory, `run-${runs += 1}`);
        const rootDirectory = join(work, 'root');
        const control = join(work, 'control');
        await mkdir(control, { recursive: true });
        const store = fileStore('tempFile', rootDirectory);
        if (call !== 'create') await store.save(chat('killed', 'zero'));
        const before = await store.load('killed');
        const ended = await startWriter({ mode: 'call', rootDirectory, chatId: 'killed', control, call, action: 'kill', at }, directory, children).ended;
        const label = `${call}, killed at ${at}`;
        if (ended.signal !== 'SIGKILL') {
          assert.equal(ended.code, 0, `${label}: ${ended.stderr}`);
          return false;
        }
        const loaded = await store.load('killed');
        if (isDeepStrictEqual(loaded, before)) found.add('before');
        else {
          assert.deepEqual(loaded?.history.map((message) => message.content), ['child'], label);
          found.add('after');
        }
        await store.saveIfUnchanged!(chat('killed', 'conditional'), loaded);
        await store.save(chat('killed', 'plain'));
        assert.deepEqual(await historyOf(store, 'killed'), ['plain'], label);
        assert.deepEqual(await readdir(rootDirectory), ['killed.json'], label);
        return true;
      };
      let at = 1;
      while (await round(at)) assert.ok((at += 1) < 100, `${call}: the call ends`);
      assert.equal(await round('after'), true, `${call}: killed after the call`);
      assert.deepEqual([...found].sort(), ['after', 'before'], call);
    }));
  });
});

// ---------------------------------------------------------------------------------------------
// Conformance
// ---------------------------------------------------------------------------------------------

// SDLC-TEST-CASE: WI-0085-10000000_TC-CONFORMANCE-PASSES
test('WI-0085-10000000_TC-CONFORMANCE-PASSES the built-in stores and a store without the method pass the suite', async () => {
  await withDirectory(async (directory) => {
    let count = 0;
    const next = (): string => join(directory, String(count += 1));
    const withoutMethod = (): ChatSessionStore => {
      const memory = testing.createMemoryChatSessionStore();
      return { load: (chatId) => memory.load(chatId), save: (session) => memory.save(session), query: (range) => memory.query(range) };
    };
    const factories: ReadonlyArray<readonly [string, () => ChatSessionStore, 'function' | 'undefined']> = [
      ['file', () => fileStore('file', next()), 'function'],
      ['tempFile', () => fileStore('tempFile', next()), 'function'],
      ['in-memory', () => testing.createMemoryChatSessionStore(), 'function'],
      ['without the method', withoutMethod, 'undefined'],
    ];
    for (const [label, create, method] of factories) {
      assert.equal(typeof create().saveIfUnchanged, method, label);
      const cases = testing.chatSessionStoreConformance(create);
      for (const rule of ['S6 ', 'S7 ']) assert.ok(cases.some((entry) => entry.name.startsWith(rule)), `${label}: the suite has a case of ${rule}`);
      for (const entry of cases) await assert.doesNotReject(entry.run(), `${label}: ${entry.name}`);
    }
  });
});

type Memory = ChatSessionStore & Required<Pick<ChatSessionStore, 'saveIfUnchanged'>>;

const memoryStore = (): Memory => testing.createMemoryChatSessionStore() as Memory;

/** FIX-STORES: in-memory stores that each break the rule named, and keep the others. */
const BROKEN_STORES: ReadonlyArray<readonly [string, 'S6' | 'S7', () => ChatSessionStore]> = [
  ['replaces whatever was loaded', 'S6', () => {
    const store = memoryStore();
    return { ...store, saveIfUnchanged: (session) => store.save(session) };
  }],
  ['rejects but has replaced', 'S6', () => {
    const store = memoryStore();
    return {
      ...store,
      saveIfUnchanged: async (session, loaded) => {
        try {
          await store.saveIfUnchanged(session, loaded);
        } catch (error) {
          await store.save(session);
          throw error;
        }
      },
    };
  }],
  ['rejects with a plain Error', 'S6', () => {
    const store = memoryStore();
    return {
      ...store,
      saveIfUnchanged: async (session, loaded) => {
        try {
          await store.saveIfUnchanged(session, loaded);
        } catch {
          throw new Error('The session changed.');
        }
      },
    };
  }],
  ['checks and then waits before it replaces', 'S6', () => {
    const store = memoryStore();
    return {
      ...store,
      saveIfUnchanged: async (session, loaded) => {
        if (!isDeepStrictEqual(await store.load(session.chatId), loaded)) {
          throw new root.ChatSessionConflictError(session.chatId, loaded === undefined ? 'exists' : 'changed');
        }
        await delay(10);
        await store.save(session);
      },
    };
  }],
  ['takes undefined for no condition', 'S7', () => {
    const store = memoryStore();
    return { ...store, saveIfUnchanged: (session, loaded) => (loaded === undefined ? store.save(session) : store.saveIfUnchanged(session, loaded)) };
  }],
];

// SDLC-TEST-CASE: WI-0085-10000000_TC-CONFORMANCE-REJECTS
test('WI-0085-10000000_TC-CONFORMANCE-REJECTS the suite fails a store that breaks S6 or S7', async () => {
  for (const [label, rule, broken] of BROKEN_STORES) {
    const failed: string[] = [];
    for (const entry of testing.chatSessionStoreConformance(broken)) {
      try {
        await entry.run();
      } catch {
        failed.push(entry.name);
      }
    }
    assert.ok(failed.some((name) => name.startsWith(`${rule} `)), `a case of ${rule} fails for the store that ${label}: ${failed.join('; ')}`);
  }
});

// ---------------------------------------------------------------------------------------------
// Documentation
// ---------------------------------------------------------------------------------------------

/** The text of the section `heading`, up to the next heading of the same or a higher level, with its whitespace collapsed. */
async function section(file: string, marker: string, heading: string): Promise<string> {
  const markdown = await readFile(join(repositoryRoot, file), 'utf8');
  const start = markdown.indexOf(`\n${marker} ${heading}\n`);
  assert.notEqual(start, -1, `missing section of ${file}: ${marker} ${heading}`);
  const rest = markdown.slice(start + 1);
  const next = new RegExp(`\\n#{2,${marker.length}} `, 'u').exec(rest);
  return (next ? rest.slice(0, next.index) : rest).replace(/\s+/gu, ' ');
}

// SDLC-TEST-CASE: WI-0085-10000000_TC-DOCUMENTATION
test('WI-0085-10000000_TC-DOCUMENTATION the conditional save is documented and the error is listed as experimental', async () => {
  assert.match(await section('README.md', '###', 'Experimental exports'), /`ChatSessionConflictError`/u);
  assert.doesNotMatch(await section('README.md', '###', 'Stable exports'), /ChatSessionConflictError/u);
  const library = await section('docs/library.md', '##', 'Chat-session store API');
  for (const text of [
    '`saveIfUnchanged', 'ChatSessionConflictError', '`changed`', '`exists`',
    'A store without `saveIfUnchanged` does not support a conditional save.',
    '`llm -c` and `llm agent -c` save without a condition.',
  ]) assert.ok(library.includes(text), `docs/library.md holds ${text}`);
  const suites = await section('docs/testing.md', '##', 'Store conformance suites and in-memory stores');
  assert.ok(suites.includes('A store without `saveIfUnchanged` passes its cases'), 'docs/testing.md says what a store without the method does');
});
