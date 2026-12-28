import { chatFactory } from '../chat.js';
import { ChatSessionStoreFactory, createChatSessionStoreFor, isAgentSession, resolveChatSessionStore, type ChatSessionStore, type ChatSessionStoreConfig, type PersistedChatSession } from '../chat-session-store.js';
import { LlmFailure } from '../errors.js';
import { newChatId } from '../run-agent.js';
import { recordInvocationFailure, type RunStore } from '../run-store.js';
import type { LlmChatMessage, LlmProvider, LlmRequest, LlmResponse } from '../types.js';
import { stderrDebugSink } from '../debug.js';
import { printResponse, type OutputWriter } from './output.js';
import type { ResponseFormat } from './arguments.js';

export interface ChatCommandOptions {
  readonly prompt: string;
  readonly chatId?: string;
  readonly continuation: boolean;
  readonly debug: boolean;
  readonly format?: ResponseFormat;
  readonly printChatId: boolean;
  readonly rootDirectory?: string;
  readonly sessionStoreConfig?: ChatSessionStoreConfig;
  readonly sessionStore?: ChatSessionStore;
  readonly provider?: LlmProvider;
  /** Tags for the run record of the turn (`--tag key=value`). */
  readonly tags?: Readonly<Record<string, string>>;
  readonly runStore?: RunStore;
  readonly write?: OutputWriter;
  readonly writeError?: OutputWriter;
  readonly writeHandoff?: OutputWriter;
}

export { newChatId };

function rawAssistantOutput(history: readonly LlmChatMessage[]): string | undefined {
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = history[index];
    if (message?.role === 'assistant' && message.content !== null) return message.content;
  }
  return undefined;
}

function printTurn(response: LlmResponse, history: readonly LlmChatMessage[], options: ChatCommandOptions): void {
  const write = options.printChatId
    ? (options.writeError ?? ((text: string) => process.stderr.write(text)))
    : (options.write ?? ((text: string) => process.stdout.write(text)));
  printResponse(response, options.format ?? 'raw', rawAssistantOutput(history), write, options.writeError);
}

function handoff(chatId: string, printChatId: boolean, write: OutputWriter = (text) => process.stdout.write(text)): void {
  if (printChatId) write(`export LLM_CHAT_ID=${JSON.stringify(chatId)}\n`);
}

/** The `configuration_error` object of a continuation that cannot start, as one line of JSON. */
export function configurationErrorLine(message: string): string {
  return JSON.stringify({ status: 'configuration_error', errors: [{ code: 'CONFIGURATION_INVALID', phase: 'configuration', message }] });
}

const DEFAULT_CHAT_REQUEST: Omit<LlmRequest, 'task'> = {
  schema: 'https://schemas.handschuh.dev/llm/request/v1',
  systemPrompt: 'Respond helpfully and concisely.',
};

export async function runChatCommand(options: ChatCommandOptions): Promise<number> {
  const writeError = options.writeError ?? ((text: string) => process.stderr.write(`${text}\n`));
  const failBeforeTurn = (status: string, code: string): Promise<void> => recordInvocationFailure({ status, errorCodes: [code], tags: options.tags, runStore: options.runStore });
  let turnStarted = false;
  try {
    const sessionConfig = options.sessionStoreConfig ?? (options.rootDirectory ? { type: 'tempFile', rootDirectory: options.rootDirectory } : undefined);
    let sessionStore: ChatSessionStore;
    try {
      sessionStore = options.sessionStore ?? await (sessionConfig === undefined ? resolveChatSessionStore() : createChatSessionStoreFor(sessionConfig));
    } catch (error) {
      // Whatever it throws, a store that cannot be resolved is a configuration failure, not a failure of the request.
      await failBeforeTurn('configuration_error', 'CONFIGURATION_INVALID');
      writeError(configurationErrorLine(error instanceof Error ? error.message : 'The chat session store could not be opened.'));
      return 1;
    }
    if (options.continuation && !process.env.LLM_CHAT_ID) {
      await failBeforeTurn('configuration_error', 'CONFIGURATION_INVALID');
      writeError(JSON.stringify({ status: 'configuration_error', errors: [{ code: 'CONFIGURATION_INVALID', phase: 'configuration', message: 'No active chat session. Start one with llm -c <prompt> or llm -c --chat-id <id> <prompt>.' }] }));
      return 1;
    }
    const chatId = ChatSessionStoreFactory.validateChatId(options.chatId ?? (options.continuation ? process.env.LLM_CHAT_ID! : newChatId()));
    let request: LlmRequest;
    let initialHistory;
    if (options.continuation) {
      const persisted = await sessionStore.load(chatId);
      if (!persisted) {
        await failBeforeTurn('configuration_error', 'CONFIGURATION_INVALID');
        writeError(JSON.stringify({ status: 'configuration_error', errors: [{ code: 'CONFIGURATION_INVALID', phase: 'configuration', message: `No valid chat session was found for LLM_CHAT_ID=${chatId}. Start a new session with llm -c <prompt>.` }] }));
        return 1;
      }
      if (isAgentSession(persisted)) {
        await failBeforeTurn('configuration_error', 'CONFIGURATION_INVALID');
        writeError(configurationErrorLine(`LLM_CHAT_ID=${chatId} names an agent session, which llm <prompt> cannot continue. Continue it with llm agent --continue <prompt>.`));
        return 1;
      }
      request = persisted.request;
      initialHistory = persisted.history;
    } else {
      request = { ...DEFAULT_CHAT_REQUEST, task: options.prompt };
    }
    const session = chatFactory.createSession({
      request,
      ...(initialHistory ? { initialHistory } : {}),
      provider: options.provider,
      eventSink: options.debug ? stderrDebugSink() : undefined,
      ...(options.runStore === undefined ? {} : { runStore: options.runStore }),
      ...(options.tags === undefined ? {} : { tags: options.tags }),
    });
    // From here the session records the turn, whatever its outcome; a failure to save it must not record a second one.
    turnStarted = true;
    const turn = options.continuation ? await session.sendUserMessage(options.prompt) : await session.complete();
    printTurn(turn.response, turn.history, options);
    await sessionStore.save({ chatId, request, history: session.history });
    handoff(chatId, options.printChatId, options.writeHandoff);
    return turn.response.status === 'success' ? 0 : 1;
  } catch (error) {
    if (!turnStarted) await failBeforeTurn('input_invalid', 'REQUEST_INVALID');
    writeError(JSON.stringify({ status: 'input_invalid', errors: [{ code: 'REQUEST_INVALID', phase: 'request', message: error instanceof Error ? error.message : 'The chat session could not be processed.' }] }));
    // Only an invalid chat identifier is a usage error; a configuration failure of a resolved store may word "identifier" too.
    const storeMisconfigured = error instanceof LlmFailure && error.code === 'CONFIGURATION_INVALID';
    return !storeMisconfigured && error instanceof Error && error.message.includes('identifier') ? 2 : 1;
  }
}

export function persistedSessionToRequest(session: PersistedChatSession): LlmRequest {
  return session.request;
}