export const REQUEST_SCHEMA = 'https://schemas.handschuh.dev/llm/request/v1' as const;
export const RESPONSE_SCHEMA = 'https://schemas.handschuh.dev/llm/response/v3' as const;
export const TOOL_DEFINITION_SCHEMA = 'https://schemas.handschuh.dev/llm/tool-definition/v1' as const;
export const TOOL_CALL_SCHEMA = 'https://schemas.handschuh.dev/llm/tool-call/v1' as const;
export const PARALLEL_TOOL_CALL_BATCH_SCHEMA = 'https://schemas.handschuh.dev/llm/parallel-tool-call-batch/v1' as const;
export const TOOL_CALLS_SCHEMA = 'https://schemas.handschuh.dev/llm/tool-calls/v1' as const;
export const TOOL_RESULT_SCHEMA = 'https://schemas.handschuh.dev/llm/tool-result/v1' as const;

/** @see schemas/request/v1/request.schema.json */
export type Thinking = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** @see schemas/request/v1/request.schema.json */
export type FileEncoding = 'utf8' | 'base64';

/** @see schemas/request/v1/request.schema.json */
export interface Credentials {
  readonly apiKey?: string;
  readonly accessToken?: string;
}

/** @see schemas/request/v1/request.schema.json */
export interface ReferenceFile {
  readonly name: string;
  readonly path: string;
  readonly type: string;
  readonly purpose: string;
  readonly encoding?: FileEncoding;
}

export type JsonObject = Readonly<Record<string, unknown>>;

/** @see schemas/request/v1/request.schema.json */
export type TaskValue = string | JsonObject;

/** @see schemas/request/v1/request.schema.json */
export type InlineJsonSchema = JsonObject;

/** @see schemas/request/v1/request.schema.json */
export interface LlmRequest {
  readonly schema: typeof REQUEST_SCHEMA;
  readonly provider?: string;
  readonly model?: string;
  readonly thinking?: Thinking;
  readonly maxFailedAttempts?: number;
  readonly maxIterations?: number;
  readonly credentials?: Credentials;
  readonly task: TaskValue;
  readonly systemPrompt?: string | null;
  readonly taskSchema?: InlineJsonSchema;
  readonly files?: readonly ReferenceFile[];
  readonly outputSchema?: InlineJsonSchema;
  readonly messages?: readonly LlmChatMessage[];
  readonly toolOptions?: ToolOptions;
}

export interface LlmSystemMessage {
  readonly role: 'system';
  readonly content: string;
}

export interface LlmUserMessage {
  readonly role: 'user';
  readonly content: string;
}

export interface LlmAssistantMessage {
  readonly role: 'assistant';
  readonly content: string | null;
  readonly toolCalls: readonly ToolCall[];
}

export interface LlmToolMessage {
  readonly role: 'tool';
  readonly toolCallId: string;
  readonly content: string;
}

export type LlmChatMessage = LlmSystemMessage | LlmUserMessage | LlmAssistantMessage | LlmToolMessage;

/**
 * @see schemas/tool-definition/v1/tool-definition.schema.json
 * @see schemas/request/v1/request.schema.json
 */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: string;
}

/**
 * @see schemas/tool-call/v1/tool-call.schema.json
 * @see schemas/parallel-tool-call-batch/v1/parallel-tool-call-batch.schema.json
 * @see schemas/tool-calls/v1/tool-calls.schema.json
 * @see schemas/response/v3/response.schema.json
 */
export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/**
 * @see schemas/parallel-tool-call-batch/v1/parallel-tool-call-batch.schema.json
 * @see schemas/tool-calls/v1/tool-calls.schema.json
 */
export type ParallelToolCallBatch = readonly ToolCall[];

/**
 * @see schemas/tool-calls/v1/tool-calls.schema.json
 * @see schemas/response/v3/response.schema.json
 */
export type ToolCalls = readonly ParallelToolCallBatch[];

/**
 * @see schemas/tool-result/v1/tool-result.schema.json
 * @see schemas/response/v3/response.schema.json
 */
export interface ToolResult {
  readonly callId: string;
  readonly name: string;
  readonly status: 'success' | 'error';
  readonly value?: unknown;
  readonly error?: {
    readonly code: string;
    readonly message: string;
  };
}

/** @see schemas/request/v1/request.schema.json */
export interface ToolOptions {
  readonly tools?: readonly ToolDefinition[];
  readonly autoInvoke?: boolean;
  readonly maxRounds?: number;
  readonly maxCalls?: number;
}

export interface ResolvedSource {
  readonly value: string;
  readonly path?: string;
}

export interface NormalizedRequest {
  readonly schema: typeof REQUEST_SCHEMA;
  readonly provider: string;
  readonly model: string;
  readonly thinking: Thinking;
  readonly maxFailedAttempts: number;
  readonly maxIterations: number;
  readonly credentials?: Credentials;
  readonly task: TaskValue;
  readonly systemPrompt: ResolvedSource | { readonly value: null };
  readonly taskSchema?: InlineJsonSchema;
  readonly files: readonly (ReferenceFile & { readonly encoding: FileEncoding; readonly content: string; readonly resolvedPath: string })[];
  readonly outputSchema?: InlineJsonSchema;
  readonly messages: readonly LlmChatMessage[];
  readonly toolOptions?: NormalizedToolOptions;
  readonly configurationRoot: string;
}

export interface NormalizedToolOptions {
  readonly tools: readonly ToolDefinition[];
  readonly autoInvoke: boolean;
  readonly maxRounds: number;
  readonly maxCalls: number;
}

export interface ProviderCompletionRequestBase {
  readonly provider: string;
  readonly model: string;
  readonly thinking: Thinking;
  readonly systemPrompt?: string;
  readonly llmPrompt: string;
  readonly task: TaskValue;
  readonly taskSchema?: InlineJsonSchema;
  readonly outputSchema?: InlineJsonSchema;
  readonly messages: readonly LlmChatMessage[];
  readonly files: readonly (ReferenceFile & { readonly encoding: FileEncoding; readonly content: string; readonly resolvedPath: string })[];
  readonly credentials?: Credentials;
  readonly signal?: AbortSignal;
}

export interface ProviderCompletionRequest extends ProviderCompletionRequestBase {
  readonly toolOptions?: NormalizedToolOptions;
  readonly toolResults?: readonly ToolResult[];
  /**
   * The most one provider call may cost, in US dollars: the smallest `maxCallCostUsd` of the budgets that apply to
   * the run. Only the claude provider uses it (`--max-budget-usd`); it is absent when no such budget applies.
   */
  readonly maxCallCostUsd?: number;
  /**
   * What the call may still spend, taken when the call was checked: for `tokens` and `costUsd`, the smallest of what is
   * left of the budgets with `maxTokens` or `maxCostUsd` that apply to the run and of the caller's limit (the
   * `remainingBudget` option), and the caller's `deadline`. A run that made no provider call counts as zero cost. What
   * is left of the cost budgets is not known when a run counted toward one made a provider call and has no reported USD
   * cost: `costUsd` is then the caller's, and absent without one. The member is absent when no such budget applies and
   * the caller gives no limit.
   */
  readonly remainingBudget?: { readonly tokens?: number; readonly costUsd?: number; readonly deadline?: Date };
}

export type ProviderCompletionDecision = 'continue' | 'stop';

/** Token counts of one or more provider calls; each member is present only when it was reported. */
export interface TokenUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

/** A cost exactly as a provider reported it. */
export interface ReportedAmount {
  readonly amount: number;
  readonly currency: string;
}

/**
 * What a provider reports about one call: usage, cost and the model that served it. A member is present only
 * when the reply carried a valid value for it; the report is left out when no member is.
 */
export interface ProviderReport {
  readonly usage?: TokenUsage;
  readonly cost?: ReportedAmount;
  readonly model?: string;
}

export interface ProviderCompletionResponse {
  readonly content: string | null;
  readonly toolCalls: ToolCalls;
  readonly decision: ProviderCompletionDecision;
  /** Optional usage, cost and model of this call. A failed call carries it on the error it throws (`report`). */
  readonly report?: ProviderReport;
}

/**
 * The cost of a run: `reported` with the provider-reported sum and its one currency, or `unknown`.
 * @see schemas/response/v3/response.schema.json
 */
export type RunCost =
  | (ReportedAmount & { readonly source: 'reported' })
  | { readonly amount: null; readonly currency: null; readonly source: 'unknown' };

/**
 * The identity and the measured facts of one run: a `complete` call, a `completeRequest` call or a chat turn.
 * @see schemas/response/v3/response.schema.json
 */
export interface RunFields {
  readonly runId: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly usage: TokenUsage;
  readonly cost: RunCost;
}

/**
 * What `completeRequest` returns: the raw result of its last provider call, the run fields of the call and
 * `errors`, which is empty unless the run record could not be written. A request that sets neither attempt limit
 * makes one provider call. `usage` and `cost` are those of all provider calls; `report` is that of the last one.
 */
export interface CompleteRequestResult extends ProviderCompletionResponse, RunFields {
  readonly errors: readonly LlmError[];
}

export interface ProviderValidationError {
  readonly code: ErrorCode;
  readonly phase: ErrorPhase;
  readonly message: string;
}

export interface ProviderValidationResult {
  readonly success: boolean;
  readonly errors: readonly ProviderValidationError[];
}

export interface LlmProvider {
  validate?(request: Pick<ProviderCompletionRequest, 'provider' | 'credentials'>): ProviderValidationResult | Promise<ProviderValidationResult>;
  complete(request: ProviderCompletionRequest): Promise<ProviderCompletionResponse>;
}

export interface ToolInvocationContext {
  readonly callId: string;
  readonly toolName: string;
  readonly round: number;
  readonly batchIndex: number;
  readonly signal: AbortSignal;
}

export interface ToolInvoker {
  invoke(call: ToolCall, context: ToolInvocationContext): Promise<unknown>;
}

export interface ChatFactoryCreateSessionOptions {
  readonly request?: LlmRequest;
  readonly initialHistory?: readonly LlmChatMessage[];
  readonly provider?: LlmProvider;
  readonly toolInvoker?: ToolInvoker;
  readonly signal?: AbortSignal;
  readonly eventSink?: import('./debug.js').DebugSink;
  readonly userMessageInterruptsToolRound?: boolean;
  readonly configurationRoot?: string;
  /** The run store every turn of the session appends its run record to; the configured store when absent. */
  readonly runStore?: import('./run-store.js').RunStore;
  /** Tags written to the run record of every turn of the session: a plain object with non-empty names and string values. Any other value refuses the turn before the provider. */
  readonly tags?: Readonly<Record<string, string>>;
}

export interface LlmChatTurn {
  readonly response: LlmResponse;
  readonly interrupted?: boolean;
  readonly blocked?: boolean;
  readonly history: readonly LlmChatMessage[];
}

export interface LlmChatSession {
  readonly history: readonly LlmChatMessage[];
  sendUserMessage(message: string): Promise<LlmChatTurn>;
  complete(): Promise<LlmChatTurn>;
  appendMessage(message: LlmChatMessage): void;
}

export interface LlmChatProvider {
  createSession(options?: ChatFactoryCreateSessionOptions): LlmChatSession;
}

/** @see schemas/response/v3/response.schema.json */
export interface SchemaMetadata {
  readonly name: string;
  readonly path?: string;
}

/** @see schemas/response/v3/response.schema.json */
export interface StructuredOutput {
  readonly $type: string;
  readonly schema: SchemaMetadata;
  readonly value: unknown;
}

/** @see schemas/response/v3/response.schema.json */
export interface RawOutput {
  readonly $type: 'string';
  readonly schema: null | string;
  readonly value: string;
}

/** @see schemas/response/v3/response.schema.json */
export type LlmOutput = StructuredOutput | RawOutput;

/** @see schemas/response/v3/response.schema.json */
export interface ToolAwareOutput {
  readonly $type: 'object';
  readonly schema: SchemaMetadata;
  readonly value: {
    readonly output: unknown;
    readonly tool_calls: ToolCalls;
  };
}

/** @see schemas/response/v3/response.schema.json */
export type ResponseStatus =
  | 'success'
  | 'cancelled'
  | 'tool_calls_pending'
  | 'tool_rounds_exhausted'
  | 'tool_invocation_error'
  | 'input_invalid'
  | 'configuration_error'
  | 'provider_error'
  | 'output_invalid'
  | 'attempts_exhausted'
  | 'unvalidated'
  | 'budget_exceeded';

/** @see schemas/response/v3/response.schema.json */
export type ErrorCode =
  | 'REQUEST_INVALID'
  | 'TASK_SCHEMA_VALIDATION_FAILED'
  | 'SOURCE_RESOLUTION_FAILED'
  | 'CONFIGURATION_INVALID'
  | 'PROVIDER_REQUEST_FAILED'
  | 'OUTPUT_JSON_INVALID'
  | 'OUTPUT_SCHEMA_VALIDATION_FAILED'
  | 'ATTEMPTS_EXHAUSTED'
  | 'OUTPUT_INVALID'
  | 'TOOL_CALL_INVALID'
  | 'TOOL_SCHEMA_INVALID'
  | 'TOOL_SCHEMA_VALIDATION_FAILED'
  | 'TOOL_RESULT_INVALID'
  | 'CANCELLED'
  | 'BUDGET_EXCEEDED';

/** @see schemas/response/v3/response.schema.json */
export type ErrorPhase =
  | 'request'
  | 'configuration'
  | 'source-resolution'
  | 'provider'
  | 'output-parsing'
  | 'output-validation'
  | 'tool-validation'
  | 'tool-invocation'
  | 'cancellation'
  | 'retry'
  | 'budget';

/** @see schemas/response/v3/response.schema.json */
export interface LlmError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly phase: ErrorPhase;
}

/** @see schemas/response/v3/response.schema.json */
export interface LlmResponse extends RunFields {
  readonly schema: typeof RESPONSE_SCHEMA;
  readonly status: ResponseStatus;
  readonly output: LlmOutput | null;
  readonly failedAttempts: number;
  readonly iterations: number;
  readonly toolRounds: number;
  readonly toolCalls: number;
  readonly toolResults: readonly ToolResult[];
  readonly errors: readonly LlmError[];
}

/**
 * High-level completion service boundary for consumers such as sdlc.
 *
 * The lower-level LlmProvider above remains the raw provider-adapter seam used
 * by this package. Consumers should depend on this contract when they need the
 * normalized request and closed response envelope.
 */
export interface ILlmProvider {
  complete(request: LlmRequest, options?: CompletionOptions): Promise<LlmResponse>;
}

export interface CompletionOptions {
  readonly provider?: LlmProvider;
  readonly configurationFilePath?: string;
  readonly configurationRoot?: string;
  readonly allowFinalSymlinkFiles?: boolean;
  readonly debug?: import('./debug.js').DebugSink;
  readonly toolInvoker?: ToolInvoker;
  readonly signal?: AbortSignal;
  readonly messageSink?: (message: LlmChatMessage) => void;
  readonly conversationHistory?: readonly LlmChatMessage[];
  /** The run store the call appends its run record to; the configured store (`resolveRunStoreConfig`) when absent. */
  readonly runStore?: import('./run-store.js').RunStore;
  /** Tags written to the run record of the call: a plain object with non-empty names and string values. Any other value refuses the call before the provider. */
  readonly tags?: Readonly<Record<string, string>>;
  /**
   * Receives each event of the call, in order: its start, each provider attempt and its one final outcome, without
   * content. `complete` and `completeRequest` wait for a returned promise; an observer that fails changes nothing.
   */
  readonly observer?: import('./call-events.js').CallObserver;
  /**
   * The caller's identifier of the operation this call belongs to, a non-empty string. Every event carries it and
   * the run record stores it as a run-record/v5 document. Anything else refuses the call before the provider.
   */
  readonly operationId?: string;
  /**
   * The caller's remaining limit for this call: tokens, cost in US dollars and a deadline. Every provider request of the
   * call carries, as its `remainingBudget`, the smallest of it and what is left of the configured budgets, and the
   * deadline. A limit that is used up (`tokens` or `costUsd` of 0 or less, or a deadline that is not after the current
   * time) refuses the call before the provider with BUDGET_EXCEEDED; a member that is not a finite number or a valid
   * Date refuses it with REQUEST_INVALID. The limit is checked once, before the first provider request, and llm does not
   * stop a call in flight at the deadline; use `signal` for that.
   */
  readonly remainingBudget?: ProviderCompletionRequest['remainingBudget'];
}

export type RequestSettingsOverrides = Partial<Pick<LlmRequest, 'provider' | 'model' | 'thinking' | 'maxFailedAttempts' | 'maxIterations'>> & {
  /** How often `completeRequest` hands a rejected provider request to the provider again, 0 (the default) through 10. */
  readonly maxProviderRetries?: number;
  /** How often `completeRequest` sends an answer that fails the output schema back, 0 (the default) through 10. */
  readonly maxCorrectionRounds?: number;
};

/** Request-directory completion boundary used by the planned `llm req` API. */
export interface CompleteRequestOptions extends CompletionOptions {
  readonly requestName: string;
  readonly requestsDirectory?: string;
  readonly parameters?: string | JsonObject;
  readonly assignments?: readonly { readonly path: string; readonly value: string }[];
  readonly files?: readonly ReferenceFile[];
  readonly settings?: RequestSettingsOverrides;
  /**
   * The name of the variant the request asks with, as the request's `<request-name>.variants.json` declares it;
   * the file's `default` variant when absent. A name the request does not declare, any name for a request without
   * a variants file included, rejects with CONFIGURATION_INVALID before any provider call.
   * @see schemas/request-variants/v1/request-variants.schema.json
   */
  readonly variant?: string;
}

/** @see schemas/request/v1/request.schema.json */
export type AnyLlmRequest = LlmRequest;

/** @see schemas/response/v3/response.schema.json */
export type AnyLlmResponse = LlmResponse;
export type AnyCompletionOptions = CompletionOptions;

export interface PromptParts {
  readonly task: string;
  readonly taskSchema?: string;
  readonly files: readonly (ReferenceFile & { readonly content: string })[];
  readonly outputSchema?: string;
}
