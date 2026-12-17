import { complete, failureStatus, RunContext, recordRun } from './complete.js';
import { LlmFailure } from './errors.js';
import { appendRunRecord } from './run-store.js';
import { buildRunRecord } from './run-record.js';
import { composePrompt, composeRequestPrompt } from './prompt.js';
import { normalizeRequest } from './normalize.js';
import { RESPONSE_SCHEMA } from './types.js';
import type {
  ChatFactoryCreateSessionOptions,
  CompletionOptions,
  LlmChatMessage,
  LlmChatProvider,
  LlmChatSession,
  LlmChatTurn,
  LlmRequest,
  LlmResponse,
} from './types.js';

const DEFAULT_REQUEST: LlmRequest = {
  schema: 'https://schemas.handschuh.dev/llm/request/v1',
  task: 'Continue the conversation.',
  systemPrompt: 'Respond helpfully and concisely.',
};

/** The response of a turn sent while another is active: no provider call is made, so only its own run fields. */
function blockedResponse(run: RunContext): LlmResponse {
  return {
    ...run.fields(),
    schema: RESPONSE_SCHEMA,
    status: 'tool_calls_pending',
    output: null,
    failedAttempts: 0,
    iterations: 0,
    toolRounds: 0,
    toolCalls: 0,
    toolResults: [],
    errors: [],
  };
}

class ChatSession implements LlmChatSession {
  private readonly request: LlmRequest;
  private readonly options: ChatFactoryCreateSessionOptions;
  private readonly messages: LlmChatMessage[] = [];
  private initialized = false;
  private activeTurn: Promise<LlmChatTurn> | undefined;
  private normalizedRequest: Awaited<ReturnType<typeof normalizeRequest>> | undefined;

  constructor(options: ChatFactoryCreateSessionOptions) {
    this.options = options;
    this.request = { ...DEFAULT_REQUEST, ...(options.request ?? {}) };
    if (options.initialHistory) {
      this.messages.push(...options.initialHistory);
      this.initialized = true;
    }
  }

  get history(): readonly LlmChatMessage[] {
    return this.messages.slice();
  }

  appendMessage(message: LlmChatMessage): void {
    if (this.activeTurn) throw new Error('LlmChatSession mutations must be serialized by the caller.');
    this.messages.push(message);
  }

  async sendUserMessage(message: string): Promise<LlmChatTurn> {
    if (!message) throw new Error('A user message must not be empty.');
    if (this.activeTurn) {
      if (!this.options.userMessageInterruptsToolRound) {
        const run = new RunContext();
        return { response: await recordRun(blockedResponse(run), run, this.options), blocked: true, history: this.history };
      }
      return this.interrupt(message);
    }
    const run = new RunContext();
    let normalized: Awaited<ReturnType<typeof normalizeRequest>>;
    try {
      await this.initialize();
      normalized = await this.normalized();
    } catch (error) {
      await this.recordRejectedTurn(error, run);
      throw error;
    }
    this.messages.push({ role: 'user', content: composePrompt({
      task: message,
      taskSchema: normalized.taskSchema ? JSON.stringify(normalized.taskSchema) : undefined,
      files: normalized.files,
      outputSchema: normalized.outputSchema ? JSON.stringify(normalized.outputSchema) : undefined,
    }) });
    return this.runCanonicalTurn();
  }

  async complete(): Promise<LlmChatTurn> {
    if (this.activeTurn) return this.activeTurn;
    try {
      await this.initialize();
    } catch (error) {
      await this.recordRejectedTurn(error, new RunContext());
      throw error;
    }
    return this.runCanonicalTurn();
  }

  /** A turn that rejects before it reaches `complete` appends its own record; the rejection is not changed. */
  private async recordRejectedTurn(error: unknown, run: RunContext): Promise<void> {
    try {
      const failure = error instanceof LlmFailure ? error : new LlmFailure('REQUEST_INVALID', 'request', 'The chat turn could not be prepared.');
      const record = buildRunRecord({
        fields: run.fields(),
        status: failureStatus(failure),
        errors: [{ code: failure.code }],
        attempts: 0,
        failedAttempts: 0,
        toolRounds: 0,
        toolCalls: 0,
        trace: run.trace,
        schemaValid: null,
        tags: this.options.tags,
      });
      await appendRunRecord(record, this.options.runStore);
    } catch {
      // A failed record of a failed turn is not reported: the turn rejects with its own error.
    }
  }

  private async initialize(): Promise<void> {
    if (this.initialized) return;
    const normalized = await this.normalized();
    const prompt = composeRequestPrompt(normalized);
    this.messages.push(
      ...(normalized.systemPrompt.value !== null ? [{ role: 'system' as const, content: normalized.systemPrompt.value }] : []),
      { role: 'user', content: prompt },
      ...normalized.messages,
    );
    this.initialized = true;
  }

  private async normalized(): Promise<Awaited<ReturnType<typeof normalizeRequest>>> {
    if (!this.normalizedRequest) this.normalizedRequest = await normalizeRequest(this.request, { configurationRoot: this.options.configurationRoot });
    return this.normalizedRequest;
  }

  private runCanonicalTurn(): Promise<LlmChatTurn> {
    const pending: LlmChatMessage[] = [];
    const completionOptions: CompletionOptions = {
      provider: this.options.provider,
      toolInvoker: this.options.toolInvoker,
      signal: this.options.signal,
      debug: this.options.eventSink,
      configurationRoot: this.options.configurationRoot,
      messageSink: (message) => pending.push(message),
      conversationHistory: this.messages,
      runStore: this.options.runStore,
      tags: this.options.tags,
    };
    const request = { ...this.request, messages: this.messages };
    const turn = complete(request, completionOptions).then((response) => {
      if (response.status === 'success') this.messages.push(...pending);
      return { response, history: this.history };
    }).finally(() => {
      this.activeTurn = undefined;
    });
    this.activeTurn = turn;
    return turn;
  }

  private async interrupt(message: string): Promise<LlmChatTurn> {
    await this.initialize();
    const normalized = await this.normalized();
    const snapshot = this.messages.slice();
    const projectedMessage = composePrompt({
      task: message,
      taskSchema: normalized.taskSchema ? JSON.stringify(normalized.taskSchema) : undefined,
      files: normalized.files,
      outputSchema: normalized.outputSchema ? JSON.stringify(normalized.outputSchema) : undefined,
    });
    const interruptRequest: LlmRequest = {
      ...this.request,
      messages: [...snapshot, { role: 'user', content: projectedMessage }],
      toolOptions: undefined,
    };
    const response = await complete(interruptRequest, {
      provider: this.options.provider,
      signal: this.options.signal,
      debug: this.options.eventSink,
      configurationRoot: this.options.configurationRoot,
      conversationHistory: interruptRequest.messages,
      runStore: this.options.runStore,
      tags: this.options.tags,
    });
    return { response, interrupted: true, history: this.history };
  }
}

export const chatFactory: LlmChatProvider = {
  createSession(options: ChatFactoryCreateSessionOptions = {}): LlmChatSession {
    return new ChatSession(options);
  },
};