import assert from 'node:assert/strict';
import { AGENT_SESSION_SCHEMA, CHAT_SESSION_SCHEMA, type AgentSessionToPersist, type ChatSessionStore, type ChatSessionTimeRange, type ChatSessionToPersist, type PersistedSession } from './chat-session-store.js';
import { RUN_RECORD_SCHEMA, type RunRecord } from './run-record.js';
import type { RunStore, RunStoreTimeRange } from './run-store.js';
import { SIGNAL_SCHEMA, type Signal } from './signal.js';
import { REQUEST_SCHEMA } from './types.js';

/** One rule of a store: `run()` resolves when the store keeps it and rejects with an error that says what broke. */
export interface ConformanceCase {
  readonly name: string;
  run(): Promise<void>;
}

/** The cases of `rules`, each over a new store of its own. */
function casesOf<Store>(createStore: () => Store | Promise<Store>, rules: ReadonlyArray<readonly [string, (store: Store) => Promise<void>]>): readonly ConformanceCase[] {
  return rules.map(([name, rule]) => ({ name, run: async () => rule(await createStore()) }));
}

// ---------------------------------------------------------------------------------------------
// Run stores
// ---------------------------------------------------------------------------------------------

const FIRST_DAY = '2026-01-01T12:00:00.000Z';
const SECOND_DAY = '2026-01-02T00:00:00.000Z';
const THIRD_DAY = '2026-01-03T23:59:59.999Z';

function runRecord(runId: string, startedAt: string = FIRST_DAY): RunRecord {
  return {
    schema: RUN_RECORD_SCHEMA,
    runId,
    tags: { suite: 'conformance' },
    inputDigest: null,
    provider: 'conformance',
    model: 'conformance/model',
    attempts: 1,
    failedAttempts: 0,
    correctionRetries: 0,
    toolRounds: 0,
    toolCalls: 0,
    stopReason: 'stop',
    startedAt,
    durationMs: 12,
    usage: { inputTokens: 3, outputTokens: 5 },
    cost: { amount: 0.25, currency: 'USD', source: 'reported' },
    status: 'success',
    schemaValid: null,
    errorCodes: [],
  };
}

function signalOf(runId: string, recordedAt: string, value = 1): Signal {
  return { schema: SIGNAL_SCHEMA, runId, metric: 'conformance.quality', value, source: 'consumer', recordedAt };
}

/** The records `iterate` yields, which must report no invalid record, in the order of their run IDs. */
async function recordsOf(store: RunStore, range?: RunStoreTimeRange): Promise<RunRecord[]> {
  const records: RunRecord[] = [];
  for await (const entry of store.iterate(range)) {
    assert.ok('record' in entry, 'iterate reports a stored record as invalid');
    records.push(entry.record);
  }
  return records.sort((left, right) => left.runId.localeCompare(right.runId));
}

/** A copy of `value` with the members of every object in the opposite order. */
function reordered<T>(value: T): T {
  if (Array.isArray(value)) return value.map(reordered) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, member]) => [key, reordered(member)])) as T;
}

async function assertConflict(store: RunStore, record: RunRecord): Promise<void> {
  await assert.rejects(store.append(record), (error: unknown) => {
    assert.ok(error instanceof Error, 'the rejection is an Error');
    assert.equal(error.name, 'RunRecordConflictError', `the rejection is a RunRecordConflictError, not ${error.name}: ${error.message}`);
    assert.equal((error as Error & { runId?: unknown }).runId, record.runId, 'the error holds the run ID');
    return true;
  }, 'append must reject a different record under a stored run ID');
}

const RUN_STORE_RULES: ReadonlyArray<readonly [string, (store: RunStore) => Promise<void>]> = [
  ['R1 append then read resolves the record, and read of an unknown run ID resolves undefined', async (store) => {
    const record = runRecord('conformance-1');
    await store.append(record);
    assert.deepEqual(await store.read(record.runId), record, 'read resolves the appended record');
    assert.equal(await store.read('conformance-unknown'), undefined, 'read of an unknown run ID resolves undefined');
  }],
  ['R2 append of an invalid run record rejects and stores nothing', async (store) => {
    const { status: _status, ...invalid } = runRecord('conformance-invalid');
    await assert.rejects(store.append(invalid as RunRecord), 'append must reject a record without a status');
    assert.deepEqual(await recordsOf(store), [], 'the rejected record is not stored');
    assert.equal(await store.read('conformance-invalid'), undefined, 'the rejected record cannot be read');
  }],
  ['R3 iterate yields each record once, and with a range those started within its inclusive bounds', async (store) => {
    const [first, second, third] = [runRecord('conformance-1', FIRST_DAY), runRecord('conformance-2', SECOND_DAY), runRecord('conformance-3', THIRD_DAY)];
    for (const record of [second, third, first]) await store.append(record);
    assert.deepEqual(await recordsOf(store), [first, second, third], 'iterate without a range yields each record once');
    const ranges: ReadonlyArray<readonly [string, RunStoreTimeRange, readonly RunRecord[]]> = [
      ['from the second', { from: new Date(SECOND_DAY) }, [second, third]],
      ['to the second', { to: new Date(SECOND_DAY) }, [first, second]],
      ['of the second alone', { from: new Date(SECOND_DAY), to: new Date(SECOND_DAY) }, [second]],
      ['of all three', { from: new Date(FIRST_DAY), to: new Date(THIRD_DAY) }, [first, second, third]],
      ['after the last', { from: new Date(Date.parse(THIRD_DAY) + 1) }, []],
      ['before the first', { to: new Date(Date.parse(FIRST_DAY) - 1) }, []],
    ];
    for (const [label, range, expected] of ranges) assert.deepEqual(await recordsOf(store, range), expected, `the range ${label}`);
  }],
  ['R4 a repeated append of the same record stores it once', async (store) => {
    const record = runRecord('conformance-1');
    await store.append(record);
    await store.append(structuredClone(record));
    await store.append(reordered(record));
    assert.deepEqual(await recordsOf(store), [record]);
  }],
  ['R5 a different record under a stored run ID rejects with RunRecordConflictError and leaves the stored one', async (store) => {
    const record = runRecord('conformance-1');
    await store.append(record);
    await assertConflict(store, { ...record, status: 'provider_error' });
    await assertConflict(store, { ...record, startedAt: THIRD_DAY });
    assert.deepEqual(await store.read(record.runId), record, 'the stored record is unchanged');
    assert.deepEqual(await recordsOf(store), [record], 'no other record is stored');
  }],
  ['R6 readSignals resolves the signals of a run in the order appended, and an empty list for a run without one', async (store) => {
    if (typeof store.appendSignal !== 'function' || typeof store.readSignals !== 'function') return;
    for (const runId of ['conformance-1', 'conformance-2', 'conformance-3']) await store.append(runRecord(runId));
    // Recorded at decreasing times, so that the order appended is not the order of the times.
    const signals = [signalOf('conformance-1', THIRD_DAY, 1), signalOf('conformance-1', SECOND_DAY, 2), signalOf('conformance-1', FIRST_DAY, 3)];
    const other = signalOf('conformance-2', SECOND_DAY, 4);
    for (const signal of [signals[0]!, other, signals[1]!, signals[2]!]) await store.appendSignal(signal);
    assert.deepEqual(await store.readSignals('conformance-1'), signals, 'the signals of the run in the order appended');
    assert.deepEqual(await store.readSignals('conformance-2'), [other], 'no signal of another run');
    assert.deepEqual(await store.readSignals('conformance-3'), [], 'a run without a signal has an empty list');
  }],
  ['R7 prune removes what lies before the cutoff, keeps the rest, resolves the counts and with dryRun changes nothing', async (store) => {
    if (typeof store.prune !== 'function') return;
    const cutoff = new Date(SECOND_DAY);
    const [old, boundary, recent] = [runRecord('conformance-1', FIRST_DAY), runRecord('conformance-2', SECOND_DAY), runRecord('conformance-3', THIRD_DAY)];
    for (const record of [old, boundary, recent]) await store.append(record);
    const signals = typeof store.appendSignal === 'function';
    const keptOfRecent = [signalOf(recent.runId, THIRD_DAY, 2), signalOf(recent.runId, SECOND_DAY, 3)];
    const keptOfOld = signalOf(old.runId, THIRD_DAY, 4);
    if (signals) {
      for (const signal of [signalOf(recent.runId, FIRST_DAY, 1), ...keptOfRecent, keptOfOld]) await store.appendSignal!(signal);
    }
    const expected = { records: 1, signals: signals ? 1 : 0 };
    const assertCounts = (counts: { readonly records: number; readonly signals: number }, label: string): void => {
      assert.deepEqual({ records: counts.records, signals: counts.signals }, expected, label);
    };

    assertCounts(await store.prune(cutoff, { dryRun: true }), 'the counts of a dry run');
    assert.deepEqual(await recordsOf(store), [old, boundary, recent], 'a dry run removes no record');
    if (signals && typeof store.readSignals === 'function') assert.equal((await store.readSignals(recent.runId)).length, 3, 'a dry run removes no signal');

    assertCounts(await store.prune(cutoff), 'the counts of a removal');
    assert.deepEqual(await recordsOf(store), [boundary, recent], 'only the record before the cutoff is removed');
    assert.equal(await store.read(old.runId), undefined, 'a removed record cannot be read');
    if (signals && typeof store.readSignals === 'function') {
      assert.deepEqual(await store.readSignals(recent.runId), keptOfRecent, 'only the signal before the cutoff is removed');
      assert.deepEqual(await store.readSignals(old.runId), [keptOfOld], 'a later signal of a removed run is kept');
    }
  }],
];

/**
 * The cases every run store passes, for any test runner. `createStore` gives a new empty store for each case. A case
 * of an optional method (`appendSignal` with `readSignals`, `prune`) passes for a store without it.
 */
export function runStoreConformance(createStore: () => RunStore | Promise<RunStore>): readonly ConformanceCase[] {
  return casesOf(createStore, RUN_STORE_RULES);
}

// ---------------------------------------------------------------------------------------------
// Chat-session stores
// ---------------------------------------------------------------------------------------------

function chatSession(chatId: string, task = 'Say hello.'): ChatSessionToPersist {
  return {
    chatId,
    request: { schema: REQUEST_SCHEMA, task, systemPrompt: 'Be brief.' },
    history: [{ role: 'user', content: task }, { role: 'assistant', content: 'Done.', toolCalls: [] }],
  };
}

function agentSession(chatId: string): AgentSessionToPersist {
  return {
    chatId,
    request: { schema: REQUEST_SCHEMA, task: 'List the files.', systemPrompt: null },
    agent: { workspace: '/conformance/workspace', tools: ['read', 'list'], allowCommands: [] },
    history: [{ role: 'user', content: 'List the files.' }, { role: 'assistant', content: 'Done.', toolCalls: [] }],
  };
}

async function loaded(store: ChatSessionStore, chatId: string): Promise<PersistedSession> {
  const session = await store.load(chatId);
  assert.ok(session, `load resolves the saved session ${chatId}`);
  return session;
}

/**
 * Make two conditional saves under `chatId` from `from`, in turn or at the same time, and assert that one resolves, that
 * the other rejects with the conflict `reason`, and that the stored session is the one whose call resolved.
 */
async function assertOneSaves(store: ChatSessionStore, chatId: string, from: PersistedSession | undefined, reason: 'changed' | 'exists', together: boolean): Promise<void> {
  const sessions = [chatSession(chatId, 'The first writer.'), chatSession(chatId, 'The second writer.')] as const;
  const save = async (session: ChatSessionToPersist): Promise<void> => store.saveIfUnchanged!(session, from);
  const outcomes = together
    ? await Promise.allSettled(sessions.map(save))
    : [...await Promise.allSettled([save(sessions[0])]), ...await Promise.allSettled([save(sessions[1])])];
  const label = `two calls ${together ? 'at the same time' : 'one after the other'}`;
  const resolved = sessions.filter((_session, index) => outcomes[index]!.status === 'fulfilled');
  assert.equal(resolved.length, 1, `of ${label} exactly one resolves`);
  const { reason: error } = outcomes.find((outcome) => outcome.status === 'rejected') as PromiseRejectedResult;
  assert.ok(error instanceof Error, 'the rejection is an Error');
  assert.equal(error.name, 'ChatSessionConflictError', `the rejection is a ChatSessionConflictError, not ${error.name}: ${error.message}`);
  assert.equal((error as Error & { chatId?: unknown }).chatId, chatId, 'the error holds the chat ID');
  assert.equal((error as Error & { reason?: unknown }).reason, reason, 'the error holds the reason');
  assert.deepEqual((await loaded(store, chatId)).history, resolved[0]!.history, `after ${label} the session of the one that resolved is stored`);
}

const CHAT_SESSION_STORE_RULES: ReadonlyArray<readonly [string, (store: ChatSessionStore) => Promise<void>]> = [
  ['S1 save then load gives a chat session and an agent session, and load of an unknown chat ID resolves undefined', async (store) => {
    const chat = chatSession('conformance-chat');
    const agent = agentSession('conformance-agent');
    await store.save(chat);
    await store.save(agent);
    const loadedChat = await loaded(store, chat.chatId);
    assert.equal(loadedChat.schema, CHAT_SESSION_SCHEMA);
    assert.equal(loadedChat.chatId, chat.chatId);
    assert.deepEqual(loadedChat.history, chat.history);
    const loadedAgent = await loaded(store, agent.chatId);
    assert.equal(loadedAgent.schema, AGENT_SESSION_SCHEMA);
    assert.equal(loadedAgent.chatId, agent.chatId);
    assert.deepEqual(loadedAgent.history, agent.history);
    assert.deepEqual('agent' in loadedAgent ? loadedAgent.agent : undefined, agent.agent, 'the agent settings are kept');
    assert.equal(await store.load('conformance-unknown'), undefined, 'load of an unknown chat ID resolves undefined');
  }],
  ['S2 save resolves no value', async (store) => {
    assert.equal(await store.save(chatSession('conformance-chat')), undefined);
    assert.equal(await store.save(agentSession('conformance-agent')), undefined);
  }],
  ['S3 a later save under the same chat ID replaces the earlier session', async (store) => {
    await store.save(chatSession('conformance-chat', 'The first task.'));
    const later = chatSession('conformance-chat', 'The second task.');
    await store.save(later);
    assert.deepEqual((await loaded(store, later.chatId)).history, later.history);
    assert.deepEqual(await store.query(), [later.chatId], 'one session is kept under the chat ID');
  }],
  ['S4 query resolves the chat IDs sorted, and with a range those updated within its inclusive bounds', async (store) => {
    const saved = ['conformance-c', 'conformance-a', 'conformance-b'];
    for (const chatId of saved) await store.save(chatSession(chatId));
    const sorted = [...saved].sort();
    assert.deepEqual(await store.query(), sorted, 'query without a range resolves every chat ID, sorted');
    const updated = new Map<string, number>();
    for (const chatId of sorted) updated.set(chatId, Date.parse((await loaded(store, chatId)).updatedAt));
    const times = [...updated.values()];
    const earliest = Math.min(...times);
    const latest = Math.max(...times);
    const ranges: ChatSessionTimeRange[] = [
      { from: new Date(earliest) },
      { to: new Date(latest) },
      { from: new Date(earliest - 1), to: new Date(latest + 1) },
      { from: new Date(latest + 1) },
      { to: new Date(earliest - 1) },
      ...times.map((time) => ({ from: new Date(time), to: new Date(time) })),
    ];
    for (const range of ranges) {
      const expected = sorted.filter((chatId) => {
        const time = updated.get(chatId)!;
        return (range.from === undefined || time >= range.from.getTime()) && (range.to === undefined || time <= range.to.getTime());
      });
      assert.deepEqual(await store.query(range), expected, `query from ${range.from?.toISOString() ?? 'the start'} to ${range.to?.toISOString() ?? 'the end'}`);
    }
  }],
  ['S5 a loaded session holds no credentials of the saved request', async (store) => {
    const credentials = { apiKey: 'conformance-secret-api-key', accessToken: 'conformance-secret-access-token' };
    for (const session of [chatSession('conformance-chat'), agentSession('conformance-agent')]) {
      await store.save({ ...session, request: { ...session.request, credentials } });
      const found = await loaded(store, session.chatId);
      assert.equal(found.request.credentials, undefined, 'the loaded request holds no credentials');
      assert.doesNotMatch(JSON.stringify(found), /conformance-secret/u, 'the loaded session holds no secret of the credentials');
    }
  }],
  ['S6 of two saveIfUnchanged calls from the same loaded session one resolves and the other rejects as changed', async (store) => {
    if (typeof store.saveIfUnchanged !== 'function') return;
    for (const together of [false, true]) {
      const chatId = together ? 'conformance-together' : 'conformance-in-turn';
      await store.save(chatSession(chatId));
      await assertOneSaves(store, chatId, await loaded(store, chatId), 'changed', together);
    }
  }],
  ['S7 of two saveIfUnchanged calls with undefined under an unused chat ID one resolves and the other rejects as existing', async (store) => {
    if (typeof store.saveIfUnchanged !== 'function') return;
    for (const together of [false, true]) {
      await assertOneSaves(store, together ? 'conformance-together' : 'conformance-in-turn', undefined, 'exists', together);
    }
  }],
];

/**
 * The cases every chat-session store passes, for any test runner. `createStore` gives a new empty store for each case. A
 * case of the optional `saveIfUnchanged` passes for a store without it.
 */
export function chatSessionStoreConformance(createStore: () => ChatSessionStore | Promise<ChatSessionStore>): readonly ConformanceCase[] {
  return casesOf(createStore, CHAT_SESSION_STORE_RULES);
}
