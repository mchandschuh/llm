import { assertUnchanged, ChatSessionStoreFactory, loadedDocument, persistedSession, validateTimeRange, type ChatSessionStore, type PersistedSession } from './chat-session-store.js';
import { LlmFailure } from './errors.js';
import type { RunRecord } from './run-record.js';
import { assertRunRecord, assertSignal, isStoredRecord, RunRecordConflictError, validateRange, type RunStore } from './run-store.js';
import type { Signal } from './signal.js';

/**
 * A run store that keeps its records and signals in the process and writes no file, with every method of `RunStore`.
 * What it takes and what it gives are copies, so that a caller cannot change a stored document.
 */
export function createMemoryRunStore(): Required<RunStore> {
  const records = new Map<string, string>();
  let signals: string[] = [];
  const parsed = <T>(text: string): T => JSON.parse(text) as T;
  return {
    async append(record) {
      assertRunRecord(record);
      const stored = records.get(record.runId);
      if (stored === undefined) records.set(record.runId, JSON.stringify(record));
      else if (!isStoredRecord(parsed<RunRecord>(stored), record)) throw new RunRecordConflictError(record.runId);
    },
    async read(runId) {
      const stored = records.get(runId);
      return stored === undefined ? undefined : parsed<RunRecord>(stored);
    },
    async *iterate(range) {
      const bounds = validateRange(range);
      for (const text of [...records.values()]) {
        const record = parsed<RunRecord>(text);
        const startedAt = Date.parse(record.startedAt);
        if (bounds.from !== undefined && startedAt < bounds.from) continue;
        if (bounds.to !== undefined && startedAt > bounds.to) continue;
        yield { record };
      }
    },
    async appendSignal(signal) {
      assertSignal(signal);
      signals.push(JSON.stringify(signal));
    },
    async readSignals(runId) {
      return signals.map((text) => parsed<Signal>(text)).filter((signal) => signal.runId === runId);
    },
    async prune(cutoff, options = {}) {
      const limit = cutoff.getTime();
      if (Number.isNaN(limit)) throw new LlmFailure('REQUEST_INVALID', 'request', 'The prune cutoff must be a valid date.');
      const oldRecords = [...records].filter(([, text]) => Date.parse(parsed<RunRecord>(text).startedAt) < limit).map(([runId]) => runId);
      const keptSignals = signals.filter((text) => Date.parse(parsed<Signal>(text).recordedAt) >= limit);
      const counts = { records: oldRecords.length, signals: signals.length - keptSignals.length };
      if (options.dryRun === true) return counts;
      for (const runId of oldRecords) records.delete(runId);
      signals = keptSignals;
      return counts;
    },
  };
}

/** A chat-session store that keeps its sessions in the process and writes no file; it keeps and gives copies. */
export function createMemoryChatSessionStore(): ChatSessionStore {
  const sessions = new Map<string, string>();
  const parsed = (text: string): PersistedSession => JSON.parse(text) as PersistedSession;
  return {
    async load(chatId) {
      const stored = sessions.get(ChatSessionStoreFactory.validateChatId(chatId));
      return stored === undefined ? undefined : parsed(stored);
    },
    async save(session) {
      const persisted = await persistedSession(session);
      sessions.set(persisted.chatId, JSON.stringify(persisted));
    },
    async saveIfUnchanged(session, loaded) {
      const expected = loadedDocument(loaded);
      const persisted = await persistedSession(session);
      // Nothing is awaited between the check and the replacement.
      assertUnchanged(persisted.chatId, sessions.get(persisted.chatId), expected);
      sessions.set(persisted.chatId, JSON.stringify(persisted));
    },
    async query(timeRange) {
      const bounds = validateTimeRange(timeRange);
      return [...sessions.values()]
        .map(parsed)
        .filter((session) => {
          const updatedAt = Date.parse(session.updatedAt);
          return (bounds.from === undefined || updatedAt >= bounds.from) && (bounds.to === undefined || updatedAt <= bounds.to);
        })
        .map((session) => session.chatId)
        .sort((left, right) => left.localeCompare(right));
    },
  };
}
