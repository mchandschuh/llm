import { chmod, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { resolveChatSessionStoreConfig, type ChatSessionStoreConfigResolutionOptions } from './chat-session-config.js';
import { boundedMessage, LlmFailure } from './errors.js';
import { createAdapterStore } from './store-adapters.js';
import type { LlmChatMessage, LlmRequest } from './types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

export const CHAT_SESSION_SCHEMA = 'https://schemas.handschuh.dev/llm/chat-session/v1' as const;
/** The schema of an agent session, a document of `llm agent -c`. @see schemas/chat-session/v2/chat-session.schema.json */
export const AGENT_SESSION_SCHEMA = 'https://schemas.handschuh.dev/llm/chat-session/v2' as const;
export const DEFAULT_CHAT_SESSION_STORE_TYPE = 'tempFile' as const;
export const DEFAULT_CHAT_SESSION_ROOT = '/tmp/.llm/chat';
const DEFAULT_PERSISTENT_CHAT_SESSION_ROOT = '.llm/chat';
const CHAT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const CHAT_SESSION_FILE_PATTERN = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63})\.json$/u;
const MAX_SESSION_BYTES = 2 * 1024 * 1024;
/** What follows the name of a session file in the name of a writer's temporary file: process ID, random part, condition. */
const WRITER_SUFFIX_PATTERN = /^\.(\d+)\.[0-9a-f]{16}(\.if)?\.tmp$/u;
/** How long a writer watches another one, whose process ID is in use, before it takes its file for a leftover. */
const LEFTOVER_AFTER_MS = 5000;
const MAX_RETRY_WAIT_MS = 100;

export interface PersistedChatSession {
  readonly schema: typeof CHAT_SESSION_SCHEMA;
  readonly chatId: string;
  readonly request: LlmRequest;
  readonly history: readonly LlmChatMessage[];
  readonly updatedAt: string;
}

export type ChatSessionToPersist = Omit<PersistedChatSession, 'schema' | 'updatedAt'>;

/** The tools of `llm agent --tools`, as an agent session stores them. */
export type AgentSessionToolName = 'read' | 'write' | 'list' | 'edit' | 'run';

/** The settings of the run that started an agent session, reused by every continuation. */
export interface AgentSessionSettings {
  /** The absolute path of the workspace directory. */
  readonly workspace: string;
  readonly tools: readonly AgentSessionToolName[];
  readonly allowCommands: readonly string[];
}

/** An agent session, a chat-session/v2 document. */
export interface PersistedAgentSession {
  readonly schema: typeof AGENT_SESSION_SCHEMA;
  readonly chatId: string;
  readonly request: LlmRequest;
  readonly agent: AgentSessionSettings;
  readonly history: readonly LlmChatMessage[];
  readonly updatedAt: string;
}

export type AgentSessionToPersist = Omit<PersistedAgentSession, 'schema' | 'updatedAt'>;

/** What the store loads: a chat session (chat-session/v1) or an agent session (chat-session/v2), told apart by `schema`. */
export type PersistedSession = PersistedChatSession | PersistedAgentSession;

export function isAgentSession(session: PersistedSession): session is PersistedAgentSession {
  return session.schema === AGENT_SESSION_SCHEMA;
}

export interface ChatSessionTimeRange {
  /** Inclusive lower bound for the persisted session's updatedAt value. */
  readonly from?: Date;
  /** Inclusive upper bound for the persisted session's updatedAt value. */
  readonly to?: Date;
}

export interface ChatSessionStore {
  load(chatId: string): Promise<PersistedSession | undefined>;
  /** Keep the session under its chat ID, replacing an earlier one, without the credentials and messages of its request. */
  save(session: ChatSessionToPersist | AgentSessionToPersist): Promise<void>;
  query(timeRange?: ChatSessionTimeRange): Promise<readonly string[]>;
  /**
   * Optional. Keep the session as `save` does, only while the stored session is still `loaded`, which is what `load`
   * resolved for its chat ID: the same document, not only the same `updatedAt`. With `undefined`, what `load` resolves
   * for an unused chat ID, keep it only while no session is stored under the chat ID. Otherwise reject with
   * `ChatSessionConflictError` and leave the stored session as it is. A store without it does not support a
   * conditional save.
   */
  saveIfUnchanged?(session: ChatSessionToPersist | AgentSessionToPersist, loaded: PersistedSession | undefined): Promise<void>;
}

/**
 * The rejection of `saveIfUnchanged`: the stored session is no longer the loaded one (`changed`), or the chat ID of a
 * session to create is used (`exists`).
 */
export class ChatSessionConflictError extends Error {
  readonly name = 'ChatSessionConflictError';

  constructor(readonly chatId: string, readonly reason: 'changed' | 'exists') {
    super(reason === 'exists'
      ? `The chat session store already holds a session under the chat ID ${chatId}.`
      : `The stored session of the chat ID ${chatId} is no longer the loaded one.`);
  }
}

/** The settings of a chat-session store: its type, and any other member its store reads. */
export interface ChatSessionStoreConfig {
  readonly type: string;
  readonly [setting: string]: unknown;
}

export type ChatSessionStoreFactoryFunction = (config: ChatSessionStoreConfig) => ChatSessionStore;

function validateChatId(chatId: string): string {
  if (!CHAT_ID_PATTERN.test(chatId)) {
    throw new LlmFailure('REQUEST_INVALID', 'request', 'The chat identifier must be 1-64 characters using letters, numbers, dot, underscore, or hyphen.');
  }
  return chatId;
}

function sessionPath(chatId: string, rootDirectory: string): string {
  const safeId = validateChatId(chatId);
  const root = resolve(rootDirectory);
  const path = resolve(root, `${safeId}.json`);
  if (path !== join(root, `${safeId}.json`) || !path.startsWith(`${root}${sep}`)) {
    throw new LlmFailure('REQUEST_INVALID', 'request', 'The chat session path is outside the approved session directory.');
  }
  return path;
}

function requestWithoutSecrets(request: LlmRequest): LlmRequest {
  const { credentials: _credentials, messages: _messages, ...safeRequest } = request;
  return safeRequest;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateToolCalls(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((call) => isRecord(call) && typeof call.id === 'string' && typeof call.name === 'string' && isRecord(call.arguments));
}

function validateMessage(value: unknown): value is LlmChatMessage {
  if (!isRecord(value) || typeof value.role !== 'string') return false;
  if ((value.role === 'system' || value.role === 'user') && typeof value.content === 'string') return true;
  if (value.role === 'assistant') {
    return (typeof value.content === 'string' || value.content === null)
      && Array.isArray(value.toolCalls)
      && value.toolCalls.every(validateToolCalls);
  }
  return value.role === 'tool' && typeof value.toolCallId === 'string' && typeof value.content === 'string';
}

function validatePersistedRequest(value: Record<string, unknown>): boolean {
  return value.schema === 'https://schemas.handschuh.dev/llm/request/v1'
    && (typeof value.task === 'string' || isRecord(value.task))
    && typeof value.systemPrompt === 'string'
    && !('messages' in value)
    && !('credentials' in value)
    && !('providerCredentials' in value);
}

function parsePersistedSession(value: unknown, expectedChatId: string): PersistedChatSession {
  if (
    !isRecord(value)
    || value.schema !== CHAT_SESSION_SCHEMA
    || value.chatId !== expectedChatId
    || !isRecord(value.request)
    || !validatePersistedRequest(value.request)
    || !Array.isArray(value.history)
    || !value.history.every(validateMessage)
    || typeof value.updatedAt !== 'string'
    || Number.isNaN(Date.parse(value.updatedAt))
  ) {
    throw new LlmFailure('REQUEST_INVALID', 'request', 'The persisted chat session is invalid or incompatible.');
  }
  return value as unknown as PersistedChatSession;
}

const agentSessionSchemaPath = fileURLToPath(new URL('../schemas/chat-session/v2/chat-session.schema.json', import.meta.url));
let agentSessionValidator: Promise<ValidateFunction> | undefined;

/** chat-session/v2 compiled on first use, so that a library import reads no schema file. */
function agentSessionValidation(): Promise<ValidateFunction> {
  agentSessionValidator ??= (async () => {
    const ajv = new Ajv2020({ allErrors: true, strict: false });
    addFormats(ajv);
    return ajv.compile(JSON.parse(await readFile(agentSessionSchemaPath, 'utf8')) as Record<string, unknown>);
  })();
  return agentSessionValidator;
}

async function isAgentSessionDocument(value: unknown, expectedChatId: string): Promise<boolean> {
  const validate = await agentSessionValidation();
  return validate(value) === true && isRecord(value) && value.chatId === expectedChatId && !Number.isNaN(Date.parse(value.updatedAt as string));
}

/** The bounds of a query as times; an invalid date or a start after its end is a REQUEST_INVALID failure. */
export function validateTimeRange(timeRange: ChatSessionTimeRange | undefined): { readonly from?: number; readonly to?: number } {
  const from = timeRange?.from?.getTime();
  const to = timeRange?.to?.getTime();
  if (from !== undefined && Number.isNaN(from)) {
    throw new LlmFailure('REQUEST_INVALID', 'request', 'The chat session query start time must be a valid date.');
  }
  if (to !== undefined && Number.isNaN(to)) {
    throw new LlmFailure('REQUEST_INVALID', 'request', 'The chat session query end time must be a valid date.');
  }
  if (from !== undefined && to !== undefined && from > to) {
    throw new LlmFailure('REQUEST_INVALID', 'request', 'The chat session query start time must not be after its end time.');
  }
  return { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) };
}

/**
 * The document a store keeps for `session`: the schema of its kind, the request without its credentials and messages,
 * and the time of the save. An invalid chat identifier or agent session is a REQUEST_INVALID failure.
 */
export async function persistedSession(session: ChatSessionToPersist | AgentSessionToPersist): Promise<PersistedSession> {
  const chatId = validateChatId(session.chatId);
  const persisted: PersistedSession = 'agent' in session
    ? { schema: AGENT_SESSION_SCHEMA, chatId, request: requestWithoutSecrets(session.request), agent: session.agent, history: session.history, updatedAt: new Date().toISOString() }
    : { schema: CHAT_SESSION_SCHEMA, chatId, request: requestWithoutSecrets(session.request), history: session.history, updatedAt: new Date().toISOString() };
  if (isAgentSession(persisted) && !(await isAgentSessionDocument(JSON.parse(JSON.stringify(persisted)), chatId))) {
    throw new LlmFailure('REQUEST_INVALID', 'request', 'The agent session does not satisfy chat-session/v2.');
  }
  return persisted;
}

function hasCode(error: unknown, code: string): boolean {
  return Boolean(error) && typeof error === 'object' && (error as { code?: unknown }).code === code;
}

/** What a caller loaded, as the JSON document a store keeps: a copy, so that a later change of it does not count. */
export function loadedDocument(loaded: PersistedSession | undefined): unknown {
  return loaded === undefined ? undefined : JSON.parse(JSON.stringify(loaded));
}

/** Throw the conflict of a conditional save unless `stored`, the text a store holds, is still the loaded document. */
export function assertUnchanged(chatId: string, stored: string | undefined, loaded: unknown): void {
  if (loaded === undefined) {
    if (stored !== undefined) throw new ChatSessionConflictError(chatId, 'exists');
    return;
  }
  let document: unknown;
  try {
    document = stored === undefined ? undefined : JSON.parse(stored);
  } catch {
    // What is not JSON is not the loaded document.
  }
  if (!isDeepStrictEqual(document, loaded)) throw new ChatSessionConflictError(chatId, 'changed');
}

async function storedText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

function processHasEnded(processId: number): boolean {
  try {
    process.kill(processId, 0);
    return false;
  } catch (error) {
    return hasCode(error, 'ESRCH');
  }
}

/**
 * Whether another writer of the session file at `path` is in the way of the writer of the temporary file `own`, after
 * removing what ended or stalled writers left behind. A conditional writer yields to every other one, a writer without
 * a condition only to conditional ones. `seen` holds when this save first saw each of the other files.
 */
async function meetsWriter(path: string, own: string, conditional: boolean, seen: Map<string, number>): Promise<boolean> {
  const root = dirname(path);
  const sessionName = basename(path);
  let met = false;
  for (const name of await readdir(root)) {
    if (name === own || !name.startsWith(sessionName)) continue;
    const writer = WRITER_SUFFIX_PATTERN.exec(name.slice(sessionName.length));
    if (!writer) continue;
    const inTheWay = conditional || writer[2] !== undefined;
    const since = seen.get(name) ?? performance.now();
    seen.set(name, since);
    if (processHasEnded(Number(writer[1])) || (inTheWay && performance.now() - since >= LEFTOVER_AFTER_MS)) {
      await unlink(join(root, name)).catch((error: unknown) => {
        if (inTheWay && !hasCode(error, 'ENOENT')) throw error;
      });
    } else if (inTheWay) {
      met = true;
    }
  }
  return met;
}

/**
 * Replace the session file at `path` with `content`, after `check` when the save has a condition, as one step among all
 * writers of the file. A writer writes its temporary file and only then lists the others, so of two writers at least
 * one sees the other. The rename of the temporary file is the commit: a writer whose file another one removed as a
 * leftover cannot rename it any more, and starts again, the check included.
 */
async function replaceSessionFile(path: string, content: string, check?: () => Promise<void>): Promise<void> {
  const seen = new Map<string, number>();
  for (let attempt = 0; ; attempt += 1) {
    const temporaryPath = `${path}.${process.pid}.${randomBytes(8).toString('hex')}${check ? '.if' : ''}.tmp`;
    let committed = false;
    try {
      await writeFile(temporaryPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try {
        await chmod(temporaryPath, 0o600);
        if (!(await meetsWriter(path, basename(temporaryPath), check !== undefined, seen))) {
          await check?.();
          await rename(temporaryPath, path);
          committed = true;
          return;
        }
      } catch (error) {
        // The temporary file is gone: another writer took it for a leftover.
        if (!hasCode(error, 'ENOENT')) throw error;
      }
    } finally {
      if (!committed) await unlink(temporaryPath).catch(() => undefined);
    }
    await delay(Math.random() * Math.min(2 ** attempt, MAX_RETRY_WAIT_MS));
  }
}

class FileBackedChatSessionStore implements ChatSessionStore {
  constructor(private readonly rootDirectory: string) {}

  async load(chatId: string): Promise<PersistedSession | undefined> {
    const path = sessionPath(chatId, this.rootDirectory);
    let source: string;
    try {
      source = await readFile(path, 'utf8');
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
      throw new LlmFailure('SOURCE_RESOLUTION_FAILED', 'source-resolution', 'The persisted chat session could not be read.');
    }
    if (Buffer.byteLength(source, 'utf8') > MAX_SESSION_BYTES) {
      throw new LlmFailure('REQUEST_INVALID', 'request', 'The persisted chat session exceeds the allowed size.');
    }
    try {
      const document: unknown = JSON.parse(source);
      if (isRecord(document) && document.schema === AGENT_SESSION_SCHEMA) {
        if (!(await isAgentSessionDocument(document, validateChatId(chatId)))) {
          throw new LlmFailure('REQUEST_INVALID', 'request', 'The persisted chat session is invalid or incompatible.');
        }
        return document as unknown as PersistedAgentSession;
      }
      return parsePersistedSession(document, validateChatId(chatId));
    } catch (error) {
      if (error instanceof LlmFailure) throw error;
      throw new LlmFailure('REQUEST_INVALID', 'request', boundedMessage('The persisted chat session is not valid JSON.'));
    }
  }

  async save(session: ChatSessionToPersist | AgentSessionToPersist): Promise<void> {
    await this.write(session);
  }

  async saveIfUnchanged(session: ChatSessionToPersist | AgentSessionToPersist, loaded: PersistedSession | undefined): Promise<void> {
    // Read before anything is awaited.
    await this.write(session, { loaded: loadedDocument(loaded) });
  }

  private async write(session: ChatSessionToPersist | AgentSessionToPersist, condition?: { readonly loaded: unknown }): Promise<void> {
    const path = sessionPath(session.chatId, this.rootDirectory);
    const root = dirname(path);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
    const persisted = await persistedSession(session);
    const content = `${JSON.stringify(persisted, null, 2)}\n`;
    if (Buffer.byteLength(content, 'utf8') > MAX_SESSION_BYTES) {
      throw new LlmFailure('REQUEST_INVALID', 'request', 'The chat session is too large to persist.');
    }
    const check = condition && (async () => assertUnchanged(persisted.chatId, await storedText(path), condition.loaded));
    try {
      await replaceSessionFile(path, content, check);
    } catch (error) {
      if (error instanceof ChatSessionConflictError) throw error;
      throw new LlmFailure('SOURCE_RESOLUTION_FAILED', 'source-resolution', 'The persisted chat session could not be written.');
    }
  }

  async query(timeRange?: ChatSessionTimeRange): Promise<readonly string[]> {
    const bounds = validateTimeRange(timeRange);
    let entries;
    try {
      entries = await readdir(this.rootDirectory, { withFileTypes: true });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return [];
      throw new LlmFailure('SOURCE_RESOLUTION_FAILED', 'source-resolution', 'The chat session directory could not be read.');
    }
    const chatIds: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = CHAT_SESSION_FILE_PATTERN.exec(entry.name);
      if (!match) continue;
      const session = await this.load(match[1]!);
      if (!session) continue;
      const updatedAt = Date.parse(session.updatedAt);
      if (bounds.from !== undefined && updatedAt < bounds.from) continue;
      if (bounds.to !== undefined && updatedAt > bounds.to) continue;
      chatIds.push(session.chatId);
    }
    return chatIds.sort((left, right) => left.localeCompare(right));
  }
}

function rootFromConfig(config: ChatSessionStoreConfig, defaultRoot: string): string {
  const root = config.rootDirectory ?? defaultRoot;
  if (typeof root !== 'string' || !root) throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'The chat session store root directory is invalid.');
  return resolve(root);
}

function createTempFileStore(config: ChatSessionStoreConfig): ChatSessionStore {
  return new FileBackedChatSessionStore(rootFromConfig(config, DEFAULT_CHAT_SESSION_ROOT));
}

function createPersistentFileStore(config: ChatSessionStoreConfig): ChatSessionStore {
  return new FileBackedChatSessionStore(rootFromConfig(config, join(homedir(), DEFAULT_PERSISTENT_CHAT_SESSION_ROOT)));
}

/** The built-in and the registered chat-session stores, by type. */
const factories = new Map<string, ChatSessionStoreFactoryFunction>([
  ['tempFile', createTempFileStore],
  ['file', createPersistentFileStore],
]);

export class ChatSessionStoreFactory {
  static register(type: string, factory: ChatSessionStoreFactoryFunction): void {
    if (!type) throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'A chat session store type is required.');
    factories.set(type, factory);
  }

  static validateChatId(chatId: string): string {
    return validateChatId(chatId);
  }

  static createChatSessionStore(config: ChatSessionStoreConfig): ChatSessionStore {
    if (!config || typeof config.type !== 'string' || !config.type) {
      throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'A chat session store type is required.');
    }
    const factory = factories.get(config.type);
    if (!factory) {
      throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', `Unknown chat session store implementation: ${config.type}.`);
    }
    return factory(config);
  }
}
/**
 * The store of `config`: a built-in or registered type as the factory creates it, otherwise the store of the adapter
 * user-level configuration names for the type.
 */
export async function createChatSessionStoreFor(config: ChatSessionStoreConfig, options: ChatSessionStoreConfigResolutionOptions = {}): Promise<ChatSessionStore> {
  if (typeof config?.type === 'string' && config.type !== '' && !factories.has(config.type)) {
    const adapted = await createAdapterStore('createChatSessionStore', config, options);
    if (adapted !== undefined) return adapted as ChatSessionStore;
  }
  // The factory also reports a type that nothing resolves.
  return ChatSessionStoreFactory.createChatSessionStore(config);
}

/** The chat-session store the layered configuration selects. */
export async function resolveChatSessionStore(options: ChatSessionStoreConfigResolutionOptions = {}): Promise<ChatSessionStore> {
  return createChatSessionStoreFor(resolveChatSessionStoreConfig(options), options);
}
