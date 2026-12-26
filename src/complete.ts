import { randomUUID } from 'node:crypto';
import { composeCorrectionPrompt, composeRequestPrompt } from './prompt.js';
import { createProvider } from './providers.js';
import { assertMatchesSchema, parseSchema, validateResponse } from './schema.js';
import { boundedMessage, errorFromFailure, LlmFailure, reportOfError, sanitizeReport } from './errors.js';
import { normalizeRequest } from './normalize.js';
import type { CompletionOptions, LlmAssistantMessage, LlmError, LlmOutput, LlmRequest, LlmResponse, LlmProvider, LlmToolMessage, LlmChatMessage, NormalizedRequest, ProviderCompletionRequest, ProviderCompletionResponse, ProviderReport, RunCost, RunFields, TokenUsage, ToolCall, ToolCalls, ToolResult } from './types.js';
import { RESPONSE_SCHEMA } from './types.js';
import { LlmFailure as Failure } from './errors.js';
import { debugException, emitDebug } from './debug.js';
import { appendRunRecord, withStoreError } from './run-store.js';
import { checkBudgets, copyCallerLimit, type BudgetAllowance } from './budgets.js';
import { buildRunRecord, completionInputDigest, INVALID_TAGS_MESSAGE, isTags, newRunTrace, stopReasonOf, withOperationId } from './run-record.js';
import { CallReporter, isOperationId } from './call-events.js';
import { deterministicSignal, SCHEMA_VALID_METRIC } from './signal.js';

const USAGE_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;

/**
 * The run of one `complete`, `completeRequest` or chat-turn call: its identity, its timing and the sum of what
 * every provider call of the run reported. Created when the call starts, filled as provider calls finish, and
 * read once when the response is built.
 */
export class RunContext {
  readonly runId = randomUUID();
  readonly startedAt = new Date().toISOString();
  /** What the run learns about itself beyond its run fields: the facts its run record needs. */
  readonly trace = newRunTrace();
  /**
   * The requests of a `complete` call that were handed to its provider, the `attempts` of its run record: one in flight
   * when the call is cancelled counts, one that is never handed over does not.
   */
  handedRequests = 0;
  private readonly startMark = performance.now();
  private provider: string | null = null;
  private requestModel: string | null = null;
  private reportedModel: string | undefined;
  private readonly usage: { -readonly [Key in keyof TokenUsage]: number } = {};
  private calls = 0;
  private everyCallReportedCost = true;
  private currency: string | undefined;
  private mixedCurrencies = false;
  private amount = 0;

  /** Name the provider and the requested model once the request is normalized. */
  identify(provider: string, model: string): void {
    this.provider = provider;
    this.requestModel = model;
  }

  /** Digest what a normalized `complete` request asks, once its inputs are resolved. */
  digestInputs(request: NormalizedRequest): void {
    this.trace.inputDigest = completionInputDigest({ task: request.task, messages: request.messages, files: request.files });
  }

  /**
   * Account for one provider call, whether it returned or threw: `reported` is what it reported, if anything.
   * Every member goes through the validity rule of the provider report first (a non-negative integer count, a
   * non-negative finite cost with a currency, a non-empty model), so an invalid member is left out and never fails the call.
   */
  record(reported: ProviderReport | undefined): void {
    const report = sanitizeReport(reported);
    this.calls += 1;
    for (const key of USAGE_KEYS) {
      const value = report?.usage?.[key];
      if (value !== undefined) this.usage[key] = (this.usage[key] ?? 0) + value;
    }
    if (report?.model !== undefined) this.reportedModel = report.model;
    if (report?.cost === undefined) {
      this.everyCallReportedCost = false;
      return;
    }
    this.currency ??= report.cost.currency;
    if (report.cost.currency !== this.currency) this.mixedCurrencies = true;
    this.amount += report.cost.amount;
  }

  private cost(): RunCost {
    if (this.calls > 0 && this.everyCallReportedCost && !this.mixedCurrencies && this.currency !== undefined) {
      return { amount: this.amount, currency: this.currency, source: 'reported' };
    }
    return { amount: null, currency: null, source: 'unknown' };
  }

  /** The run fields as they stand now; the duration is measured at this call. */
  fields(): RunFields {
    return {
      runId: this.runId,
      provider: this.provider,
      model: this.provider === null ? null : this.reportedModel ?? this.requestModel,
      startedAt: this.startedAt,
      durationMs: Math.max(0, Math.round(performance.now() - this.startMark)),
      usage: { ...this.usage },
      cost: this.cost(),
    };
  }
}

function response(run: RunContext, status: LlmResponse['status'], output: LlmOutput | null, failedAttempts: number, iterations: number, errors: readonly LlmError[]): LlmResponse {
  const result: LlmResponse = { schema: RESPONSE_SCHEMA, status, output, failedAttempts, iterations, toolRounds: 0, toolCalls: 0, toolResults: [], errors: errors.slice(0, 10), ...run.fields() };
  validateResponse(result);
  return result;
}

async function validateProvider(provider: LlmProvider, request: Pick<ProviderCompletionRequest, 'provider' | 'credentials'>, options: CompletionOptions, run: RunContext): Promise<LlmResponse | undefined> {
  if (!provider.validate) return undefined;
  try {
    const result = await provider.validate(request);
    if (result.success) return undefined;
    const errors = result.errors.map((error) => ({ code: error.code, phase: error.phase, message: boundedMessage(error.message) }));
    emitDebug(options.debug, 'llm.validation.failed', { provider: request.provider, errors });
    return response(run, 'configuration_error', null, 0, 0, errors);
  } catch (error) {
    emitDebug(options.debug, 'llm.error', { phase: 'provider-validation', error: debugException(error) });
    return response(run, 'configuration_error', null, 0, 0, [errorFromFailure(new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'Provider configuration validation failed.'))]);
  }
}

function outputFromText(text: string, schema: ReturnType<typeof parseSchema> | undefined, run: RunContext): LlmOutput {
  if (!schema) return { $type: 'string', schema: null, value: text };
  run.trace.outputChecked = true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LlmFailure('OUTPUT_JSON_INVALID', 'output-parsing', 'Provider output was not valid JSON.');
  }
  assertMatchesSchema(parsed, schema, 'OUTPUT_SCHEMA_VALIDATION_FAILED', 'output-validation');
  const type = Array.isArray(parsed) ? 'array' : parsed === null ? 'null' : typeof parsed;
  return { $type: type, schema: { name: schema.name, ...(schema.path ? { path: schema.path } : {}) }, value: parsed };
}

export function failureStatus(failure: LlmFailure): LlmResponse['status'] {
  if (failure.code === 'REQUEST_INVALID' || failure.code === 'TASK_SCHEMA_VALIDATION_FAILED') return 'input_invalid';
  if (failure.code === 'BUDGET_EXCEEDED') return 'budget_exceeded';
  if (failure.code === 'CANCELLED') return 'cancelled';
  if (failure.code === 'SOURCE_RESOLUTION_FAILED' || failure.code === 'CONFIGURATION_INVALID') return 'configuration_error';
  if (failure.code === 'OUTPUT_JSON_INVALID' || failure.code === 'OUTPUT_SCHEMA_VALIDATION_FAILED' || failure.code === 'OUTPUT_INVALID') return 'output_invalid';
  return 'provider_error';
}

/**
 * Check the budgets that apply to this call. Returns what the call learns from them, or the response that ends it:
 * `budget_exceeded` for a refusal, `configuration_error` when the budgets or the spend cannot be known. `callerLimit` is
 * the copy of `options.remainingBudget` taken when the call was made.
 */
async function budgetGate(options: CompletionOptions, callerLimit: CompletionOptions['remainingBudget'], run: RunContext): Promise<{ readonly allowance: BudgetAllowance } | { readonly refusal: LlmResponse }> {
  try {
    return { allowance: await checkBudgets({ runStore: options.runStore, callerLimit, signal: options.signal }) };
  } catch (error) {
    // Aborted while the budgets were read: the outcome of a call cancelled before its provider call.
    if (error instanceof Failure && error.code === 'CANCELLED') {
      observeCancellation(options, 'before-provider-request', 0, 0, 0);
      const refusal = cancelledResponse(run, [], 0, 0, 0, 0);
      completeCancellation(options, 'before-provider-request', 0, 0, 0);
      return { refusal };
    }
    emitDebug(options.debug, 'llm.error', { phase: 'budget', error: debugException(error) });
    const failure = error instanceof Failure ? error : new Failure('CONFIGURATION_INVALID', 'configuration', 'The budgets could not be checked.');
    return { refusal: response(run, failureStatus(failure), null, 0, 0, [errorFromFailure(failure)]) };
  }
}

function validationMessages(failure: LlmFailure): string[] {
  return [boundedMessage(failure.message)];
}

function toolResponse(run: RunContext, status: LlmResponse['status'], output: LlmResponse['output'], failedAttempts: number, iterations: number, toolRounds: number, toolCalls: number, toolResults: readonly ToolResult[], errors: readonly LlmError[]): LlmResponse {
  const result: LlmResponse = { schema: RESPONSE_SCHEMA, status, output, failedAttempts, iterations, toolRounds, toolCalls, toolResults: toolResults.slice(0, 128), errors: errors.slice(0, 10), ...run.fields() };
  validateResponse(result);
  return result;
}

function toolAwareOutput(value: { readonly output: unknown; readonly tool_calls: ToolCalls }): LlmResponse['output'] {
  return { $type: 'object', schema: { name: 'https://schemas.handschuh.dev/llm/output' }, value };
}

function toolFailure(code: string, message: string, phase: LlmError['phase'] = 'tool-validation'): LlmError {
  return { code: code as LlmError['code'], message: boundedMessage(message), phase };
}

function toolCallCount(calls: ToolCalls): number {
  return calls.reduce((total, batch) => total + batch.length, 0);
}

function initialMessages(request: NormalizedRequest, prompt: string): LlmChatMessage[] {
  return [
    ...(request.systemPrompt.value !== null ? [{ role: 'system' as const, content: request.systemPrompt.value }] : []),
    { role: 'user', content: prompt },
    ...request.messages,
  ];
}

function conversationMessages(request: NormalizedRequest, prompt: string, history: readonly LlmChatMessage[] | undefined): LlmChatMessage[] {
  return history ? [...history] : initialMessages(request, prompt);
}

function assistantMessage(providerResult: ProviderCompletionResponse): LlmAssistantMessage {
  return {
    role: 'assistant',
    content: providerResult.content,
    toolCalls: providerResult.toolCalls.flat(),
  };
}

function toolMessage(call: ToolCall, result: ToolResult): LlmToolMessage {
  const content = result.status === 'error'
    ? JSON.stringify({ error: { code: result.error?.code ?? 'TOOL_INVOCATION_FAILED', message: boundedMessage(result.error?.message ?? 'The tool invocation failed.').slice(0, 400) } })
    : JSON.stringify(result.value);
  return {
    role: 'tool',
    toolCallId: call.id,
    content,
  };
}

function emitMessage(options: CompletionOptions, message: LlmChatMessage): void {
  try {
    options.messageSink?.(message);
  } catch {
    // Session history observers must not change completion behavior.
  }
}

function validateToolCalls(request: NormalizedRequest, calls: ToolCalls, completedRounds: number): void {
  if (!request.toolOptions) throw new Failure('TOOL_CALL_INVALID', 'tool-validation', 'Tool calls require toolOptions.');
  if (completedRounds + calls.length > request.toolOptions.maxRounds) throw new Failure('TOOL_CALL_INVALID', 'tool-validation', 'The tool-round limit would be exceeded; the response is unvalidated and no tool calls may execute.');
  const definitions = new Map(request.toolOptions.tools.map((tool) => [tool.name, tool]));
  const ids = new Set<string>();
  for (const batch of calls) {
    if (batch.length === 0) throw new Failure('TOOL_CALL_INVALID', 'tool-validation', 'A parallel tool call batch must contain at least one call.');
    for (const call of batch) {
      if (ids.has(call.id)) throw new Failure('TOOL_CALL_INVALID', 'tool-validation', 'Tool call identifiers must be unique.');
      ids.add(call.id);
      const definition = definitions.get(call.name);
      if (!definition) throw new Failure('TOOL_CALL_INVALID', 'tool-validation', `The model requested undeclared tool '${call.name}'.`);
      if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) throw new Failure('TOOL_CALL_INVALID', 'tool-validation', `Tool '${call.name}' arguments must be an object.`);
      const schema = parseSchema(definition.inputSchema);
      assertMatchesSchema(call.arguments, schema, 'TOOL_SCHEMA_VALIDATION_FAILED', 'tool-validation');
    }
  }
}

function resultForCall(call: ToolCall, result: unknown): ToolResult {
  return { callId: call.id, name: call.name, status: 'success', value: result };
}

async function invokeParallelToolBatch(request: NormalizedRequest, options: CompletionOptions, batch: readonly ToolCall[], round: number, batchIndex: number): Promise<ToolResult[]> {
  if (!options.toolInvoker) throw new Failure('CONFIGURATION_INVALID', 'configuration', 'autoInvoke requires an injected ToolInvoker.');
  const signal = options.signal ?? new AbortController().signal;
  emitDebug(options.debug, 'llm.tool.batch.start', { round, batchIndex, callIds: batch.map((call) => call.id) });
  const results = await Promise.all(batch.map(async (call) => {
    emitDebug(options.debug, 'llm.tool.call', { round, batchIndex, callId: call.id, toolName: call.name, arguments: call.arguments });
    if (signal.aborted) return undefined;
    try {
      const result = await options.toolInvoker!.invoke(call, { callId: call.id, toolName: call.name, round, batchIndex, signal });
      const toolResult = resultForCall(call, result);
      emitDebug(options.debug, 'llm.tool.result', toolResult);
      return toolResult;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The tool invocation failed.';
      const toolResult = { callId: call.id, name: call.name, status: 'error' as const, error: { code: 'TOOL_INVOCATION_FAILED', message: boundedMessage(message) } };
      emitDebug(options.debug, 'llm.tool.result', toolResult);
      return toolResult;
    }
  }));
  const settledResults = results.filter((result): result is ToolResult => result !== undefined);
  emitDebug(options.debug, 'llm.tool.batch.end', { round, batchIndex, callIds: settledResults.map((result) => result.callId), resultStatuses: settledResults.map((result) => result.status) });
  return settledResults;
}

function cancelledResponse(run: RunContext, completedToolResults: readonly ToolResult[], failedAttempts: number, iterations: number, toolRounds: number, toolCalls: number): LlmResponse {
  return toolResponse(run, 'cancelled', null, failedAttempts, iterations, toolRounds, toolCalls, completedToolResults, [toolFailure('CANCELLED', 'The completion was cancelled.', 'cancellation')]);
}

function observeCancellation(options: CompletionOptions, phase: string, iterations: number, toolRounds: number, toolCalls: number): void {
  emitDebug(options.debug, 'llm.cancel.observed', { phase, iterations, toolRounds, toolCalls });
}

function completeCancellation(options: CompletionOptions, phase: string, iterations: number, toolRounds: number, toolCalls: number): void {
  emitDebug(options.debug, 'llm.cancelled', { phase, iterations, toolRounds, toolCalls });
}

async function completeToolInternalImpl(request: LlmRequest | unknown, options: CompletionOptions, callerLimit: CompletionOptions['remainingBudget'], run: RunContext, reporter: CallReporter): Promise<LlmResponse> {
  let normalized: NormalizedRequest;
  try {
    normalized = await normalizeRequest(request, options);
    run.identify(normalized.provider, normalized.model);
    run.digestInputs(normalized);
    if (normalized.taskSchema) {
      const schema = parseSchema(normalized.taskSchema);
      assertMatchesSchema(normalized.task, schema, 'TASK_SCHEMA_VALIDATION_FAILED', 'request');
    }
    if (normalized.outputSchema) parseSchema(normalized.outputSchema);
  } catch (error) {
    emitDebug(options.debug, 'llm.error', { phase: 'request', error: debugException(error) });
    const failure = error instanceof Failure ? error : new Failure('REQUEST_INVALID', 'request', 'Request preparation failed.');
    return toolResponse(run, failureStatus(failure), null, 0, 0, 0, 0, [], [errorFromFailure(failure)]);
  }
  const budget = await budgetGate(options, callerLimit, run);
  if ('refusal' in budget) return budget.refusal;
  let provider: LlmProvider;
  try {
    provider = options.provider ?? createProvider(normalized.provider);
  } catch (error) {
    const failure = error instanceof Failure ? error : new Failure('CONFIGURATION_INVALID', 'configuration', 'The provider could not be created.');
    return toolResponse(run, 'configuration_error', null, 0, 0, 0, 0, [], [errorFromFailure(failure)]);
  }
  if (!normalized.toolOptions) return response(run, 'configuration_error', null, 0, 0, [toolFailure('CONFIGURATION_INVALID', 'toolOptions is required for tool completion.', 'configuration')]);
  if (normalized.toolOptions.autoInvoke && !options.toolInvoker) return toolResponse(run, 'configuration_error', null, 0, 0, 0, 0, [], [toolFailure('CONFIGURATION_INVALID', 'autoInvoke requires an injected ToolInvoker.', 'configuration')]);
  const validation = await validateProvider(provider, { provider: normalized.provider, credentials: normalized.credentials }, options, run);
  if (validation) return toolResponse(run, 'configuration_error', null, 0, 0, 0, 0, [], validation.errors);
  let failedAttempts = 0;
  let iterations = 0;
  let toolRounds = 0;
  let totalToolCalls = 0;
  let prompt = composeRequestPrompt(normalized as unknown as NormalizedRequest);
  const messages = conversationMessages(normalized, prompt, options.conversationHistory);
  let toolResults: ToolResult[] = [];
  const completedToolResults: ToolResult[] = [];
  const outputSchema = normalized.outputSchema ? parseSchema(normalized.outputSchema) : undefined;
  let correcting = false;
  const cancelledBeforeRequest = (): LlmResponse => {
    observeCancellation(options, 'before-provider-request', iterations, toolRounds, totalToolCalls);
    const result = cancelledResponse(run, completedToolResults, failedAttempts, iterations, toolRounds, totalToolCalls);
    completeCancellation(options, 'before-provider-request', iterations, toolRounds, totalToolCalls);
    return result;
  };
  while (iterations < normalized.maxIterations) {
    if (options.signal?.aborted) return cancelledBeforeRequest();
    let providerResult: ProviderCompletionResponse;
    try {
      const providerRequest = { provider: normalized.provider, model: normalized.model, thinking: normalized.thinking, ...(normalized.systemPrompt.value !== null ? { systemPrompt: normalized.systemPrompt.value } : {}), llmPrompt: prompt, task: normalized.task, taskSchema: normalized.taskSchema, ...(normalized.outputSchema === undefined ? {} : { outputSchema: normalized.outputSchema }), messages: messages.slice(), files: normalized.files, credentials: normalized.credentials, signal: options.signal, toolOptions: normalized.toolOptions, toolResults, ...budget.allowance };
      emitDebug(options.debug, 'llm.request', request);
      emitDebug(options.debug, 'llm.provider.request', providerRequest);
      const sent = await reporter.attempt(options.signal, () => {
        if (correcting) run.trace.correctionRetries += 1;
        run.handedRequests += 1;
        return provider.complete(providerRequest);
      });
      if (sent === undefined) return cancelledBeforeRequest();
      providerResult = sent.response;
      run.record(providerResult.report);
      run.trace.stopReason = stopReasonOf(providerResult.decision);
      emitDebug(options.debug, 'llm.provider.response', providerResult);
      iterations += 1;
      if (options.signal?.aborted) {
        observeCancellation(options, 'after-provider-response', iterations, toolRounds, totalToolCalls);
        const result = cancelledResponse(run, completedToolResults, failedAttempts, iterations, toolRounds, totalToolCalls);
        completeCancellation(options, 'after-provider-response', iterations, toolRounds, totalToolCalls);
        return result;
      }
    } catch (error) {
      run.record(reportOfError(error));
      if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        observeCancellation(options, 'provider-abort', iterations, toolRounds, totalToolCalls);
        const result = cancelledResponse(run, completedToolResults, failedAttempts, iterations, toolRounds, totalToolCalls);
        completeCancellation(options, 'provider-abort', iterations, toolRounds, totalToolCalls);
        return result;
      }
      emitDebug(options.debug, 'llm.error', { phase: 'provider', attempt: failedAttempts + 1, error: debugException(error) });
      const failure = error instanceof Failure ? error : new Failure('PROVIDER_REQUEST_FAILED', 'provider', 'The provider request failed before a usable response was returned.');
      failedAttempts += 1;
      if (failedAttempts >= normalized.maxFailedAttempts) return toolResponse(run, 'attempts_exhausted', null, failedAttempts, iterations, toolRounds, totalToolCalls, completedToolResults, [errorFromFailure(new Failure('ATTEMPTS_EXHAUSTED', 'retry', 'The provider failure-attempt limit was exhausted.'))]);
      continue;
    }
    const calls: ToolCalls = providerResult.toolCalls;
    if (providerResult.decision !== 'continue' && providerResult.decision !== 'stop') {
      const failure = new Failure('PROVIDER_REQUEST_FAILED', 'provider', 'The provider returned a missing or unsupported completion decision.');
      return toolResponse(run, 'provider_error', null, failedAttempts, iterations, toolRounds, totalToolCalls, completedToolResults, [errorFromFailure(failure)]);
    }
    if (providerResult.decision === 'continue') {
      if (calls.length === 0) {
        const failure = new Failure('PROVIDER_REQUEST_FAILED', 'provider', 'The provider selected continuation without returning tool calls.');
        return toolResponse(run, 'provider_error', null, failedAttempts, iterations, toolRounds, totalToolCalls, completedToolResults, [errorFromFailure(failure)]);
      }
      try { validateToolCalls(normalized, calls, toolRounds); } catch (error) {
        const failure = error instanceof Failure ? error : new Failure('TOOL_CALL_INVALID', 'tool-validation', 'The provider tool-call response was not validated.');
        return toolResponse(run, failure.message.includes('round limit') ? 'unvalidated' : 'output_invalid', null, failedAttempts, iterations, toolRounds, totalToolCalls, completedToolResults, [errorFromFailure(failure)]);
      }
      const count = toolCallCount(calls);
      if (totalToolCalls + count > normalized.toolOptions.maxCalls) return toolResponse(run, 'unvalidated', null, failedAttempts, iterations, toolRounds, totalToolCalls, completedToolResults, [toolFailure('TOOL_CALL_INVALID', 'The tool-call count would exceed the configured limit.')]);
      totalToolCalls += count;
      const assistant = assistantMessage(providerResult);
      messages.push(assistant);
      emitMessage(options, assistant);
      if (!normalized.toolOptions.autoInvoke) return toolResponse(run, 'tool_calls_pending', toolAwareOutput({ output: null, tool_calls: calls }), failedAttempts, iterations, toolRounds, totalToolCalls, completedToolResults, []);
      toolResults = [];
      for (let batchIndex = 0; batchIndex < calls.length; batchIndex += 1) {
        if (options.signal?.aborted) {
          observeCancellation(options, 'before-tool-batch', iterations, toolRounds, totalToolCalls);
          const result = cancelledResponse(run, completedToolResults, failedAttempts, iterations, toolRounds, totalToolCalls);
          completeCancellation(options, 'before-tool-batch', iterations, toolRounds, totalToolCalls);
          return result;
        }
        const batchResults = await invokeParallelToolBatch(normalized, options, calls[batchIndex]!, toolRounds, batchIndex);
        toolResults.push(...batchResults);
        for (const [index, result] of batchResults.entries()) {
          const call = calls[batchIndex]![index];
          if (call) {
            const message = toolMessage(call, result);
            messages.push(message);
            emitMessage(options, message);
          }
        }
      }
      completedToolResults.push(...toolResults);
      if (options.signal?.aborted) {
        observeCancellation(options, 'after-tool-batch', iterations, toolRounds, totalToolCalls);
        const result = cancelledResponse(run, completedToolResults, failedAttempts, iterations, toolRounds, totalToolCalls);
        completeCancellation(options, 'after-tool-batch', iterations, toolRounds, totalToolCalls);
        return result;
      }
      toolRounds += calls.length;
      prompt = composeRequestPrompt(normalized as unknown as NormalizedRequest);
      correcting = false;
      continue;
    }
    if (calls.length > 0) {
      const failure = new Failure('PROVIDER_REQUEST_FAILED', 'provider', 'The provider selected final completion while returning tool calls.');
      return toolResponse(run, 'provider_error', null, failedAttempts, iterations, toolRounds, totalToolCalls, completedToolResults, [errorFromFailure(failure)]);
    }
    try {
      const text = providerResult.content ?? '';
      if (!outputSchema) {
        emitMessage(options, { role: 'assistant', content: text, toolCalls: [] });
        return toolResponse(run, 'success', { $type: 'string', schema: null, value: text }, failedAttempts, iterations, toolRounds, totalToolCalls, completedToolResults, []);
      }
      run.trace.outputChecked = true;
      const parsed = JSON.parse(text) as unknown;
      assertMatchesSchema(parsed, outputSchema, 'OUTPUT_SCHEMA_VALIDATION_FAILED', 'output-validation');
      emitMessage(options, { role: 'assistant', content: text, toolCalls: [] });
      return toolResponse(run, 'success', toolAwareOutput({ output: parsed, tool_calls: [] }), failedAttempts, iterations, toolRounds, totalToolCalls, completedToolResults, []);
    } catch (error) {
      const failure = error instanceof Failure ? error : new Failure('OUTPUT_INVALID', 'output-validation', 'Provider output did not satisfy the configured output schema.');
      if (iterations >= normalized.maxIterations) return toolResponse(run, 'output_invalid', null, failedAttempts, iterations, toolRounds, totalToolCalls, completedToolResults, [errorFromFailure(failure)]);
      prompt = composeCorrectionPrompt(normalized as unknown as NormalizedRequest, providerResult.content ?? '', validationMessages(failure));
      correcting = true;
    }
  }
  return toolResponse(run, 'output_invalid', null, failedAttempts, iterations, toolRounds, totalToolCalls, completedToolResults, [toolFailure('OUTPUT_INVALID', 'Provider output did not satisfy the configured output schema.', 'output-validation')]);
}

async function completeToolInternal(request: LlmRequest | unknown, options: CompletionOptions, callerLimit: CompletionOptions['remainingBudget'], run: RunContext, reporter: CallReporter): Promise<LlmResponse> {
  const result = await completeToolInternalImpl(request, options, callerLimit, run, reporter);
  emitDebug(options.debug, 'llm.response', result);
  return result;
}

async function completeV1Internal(request: LlmRequest | unknown, options: CompletionOptions, callerLimit: CompletionOptions['remainingBudget'], run: RunContext, reporter: CallReporter): Promise<LlmResponse> {
  let normalized: NormalizedRequest;
  try {
    normalized = await normalizeRequest(request, options);
    run.identify(normalized.provider, normalized.model);
    run.digestInputs(normalized);
    if (normalized.taskSchema) {
      const schema = parseSchema(normalized.taskSchema);
      assertMatchesSchema(normalized.task, schema, 'TASK_SCHEMA_VALIDATION_FAILED', 'request');
    }
    if (normalized.outputSchema) parseSchema(normalized.outputSchema);
  } catch (error) {
    emitDebug(options.debug, 'llm.error', { phase: 'request', error: debugException(error) });
    const failure = error instanceof LlmFailure ? error : new LlmFailure('REQUEST_INVALID', 'request', 'Request preparation failed.');
    const result = response(run, failureStatus(failure), null, 0, 0, [errorFromFailure(failure)]);
    emitDebug(options.debug, 'llm.response', result);
    return result;
  }

  const budget = await budgetGate(options, callerLimit, run);
  if ('refusal' in budget) {
    emitDebug(options.debug, 'llm.response', budget.refusal);
    return budget.refusal;
  }
  let provider: LlmProvider;
  try {
    provider = options.provider ?? createProvider(normalized.provider);
  } catch (error) {
    const failure = error instanceof LlmFailure ? error : new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'The provider could not be created.');
    const result = response(run, 'configuration_error', null, 0, 0, [errorFromFailure(failure)]);
    emitDebug(options.debug, 'llm.response', result);
    return result;
  }
  const validation = await validateProvider(provider, { provider: normalized.provider, credentials: normalized.credentials }, options, run);
  if (validation) return validation;
  const outputSchema = normalized.outputSchema ? parseSchema(normalized.outputSchema) : undefined;
  let failedAttempts = 0;
  let iterations = 0;
  let prompt = composeRequestPrompt(normalized);
  let lastOutputFailure: LlmFailure | undefined;
  let correcting = false;
  // As on the tool-capable path: no attempt is handed to the provider once the signal is aborted, and a rejection
  // while it is aborted ends the call without a further attempt.
  const cancelled = (phase: string): LlmResponse => {
    observeCancellation(options, phase, iterations, 0, 0);
    const result = cancelledResponse(run, [], failedAttempts, iterations, 0, 0);
    completeCancellation(options, phase, iterations, 0, 0);
    emitDebug(options.debug, 'llm.response', result);
    return result;
  };

  while (iterations < normalized.maxIterations) {
    if (options.signal?.aborted) return cancelled('before-provider-request');
    let raw: string;
    try {
      const providerRequest = { provider: normalized.provider, model: normalized.model, thinking: normalized.thinking, ...(normalized.systemPrompt.value !== null ? { systemPrompt: normalized.systemPrompt.value } : {}), llmPrompt: prompt, task: normalized.task, taskSchema: normalized.taskSchema, ...(normalized.outputSchema === undefined ? {} : { outputSchema: normalized.outputSchema }), messages: conversationMessages(normalized, prompt, options.conversationHistory), files: normalized.files, credentials: normalized.credentials, signal: options.signal, ...budget.allowance };
      emitDebug(options.debug, 'llm.request', request);
      emitDebug(options.debug, 'llm.provider.request', providerRequest);
      const sent = await reporter.attempt(options.signal, () => {
        if (correcting) run.trace.correctionRetries += 1;
        run.handedRequests += 1;
        return provider.complete(providerRequest);
      });
      if (sent === undefined) return cancelled('before-provider-request');
      const providerResult = sent.response;
      run.record(providerResult.report);
      run.trace.stopReason = stopReasonOf(providerResult.decision);
      raw = providerResult.content ?? '';
      emitDebug(options.debug, 'llm.provider.response', raw);
      iterations += 1;
    } catch (error) {
      run.record(reportOfError(error));
      if (options.signal?.aborted) return cancelled('provider-abort');
      emitDebug(options.debug, 'llm.error', { phase: 'provider', attempt: failedAttempts + 1, error: debugException(error) });
      const failure = error instanceof LlmFailure ? error : new LlmFailure('PROVIDER_REQUEST_FAILED', 'provider', 'The provider request failed before a usable response was returned.');
      failedAttempts += 1;
      if (failedAttempts >= normalized.maxFailedAttempts) {
        const result = response(run, 'attempts_exhausted', null, failedAttempts, iterations, [errorFromFailure(new LlmFailure('ATTEMPTS_EXHAUSTED', 'retry', 'The provider failure-attempt limit was exhausted.'))]);
        emitDebug(options.debug, 'llm.response', result);
        return result;
      }
      continue;
    }
    try {
      const output = outputFromText(raw, outputSchema, run);
      emitMessage(options, { role: 'assistant', content: raw, toolCalls: [] });
      const result = response(run, 'success', output, failedAttempts, iterations, []);
      emitDebug(options.debug, 'llm.response', result);
      return result;
    } catch (error) {
      const failure = error instanceof LlmFailure ? error : new LlmFailure('OUTPUT_INVALID', 'output-validation', 'Provider output did not satisfy the configured output schema.');
      lastOutputFailure = failure;
      if (!outputSchema || iterations >= normalized.maxIterations) break;
      prompt = composeCorrectionPrompt(normalized, raw, validationMessages(failure));
      correcting = true;
    }
  }

  const failure = lastOutputFailure ?? new LlmFailure('OUTPUT_INVALID', 'output-validation', 'Provider output did not satisfy the configured output schema.');
  const result = response(run, 'output_invalid', null, failedAttempts, iterations, [errorFromFailure(failure)]);
  emitDebug(options.debug, 'llm.response', result);
  return result;
}

/**
 * Append the run record of a finished call to the run store, then its `llm.schema_valid` signal when an output
 * was checked, and return the response. A store that cannot be resolved or written never loses the result: the
 * failure, the first of the record and its signal, is added to the response's `errors` (at most 10). `reporter`
 * delivers `call-ended` with the members of the record, whether or not the store took it.
 */
export async function recordRun(response: LlmResponse, run: RunContext, options: Pick<CompletionOptions, 'runStore' | 'tags' | 'operationId'>, reporter?: CallReporter): Promise<LlmResponse> {
  const schemaValid = run.trace.outputChecked ? response.status === 'success' : null;
  const record = withOperationId(buildRunRecord({
    fields: response,
    status: response.status,
    errors: response.errors,
    attempts: run.handedRequests,
    failedAttempts: response.failedAttempts,
    toolRounds: response.toolRounds,
    toolCalls: response.toolCalls,
    trace: run.trace,
    schemaValid,
    // A call refused for its tags, or for its operationId beside them, is recorded without tags no record can hold.
    tags: isTags(options.tags) ? options.tags : undefined,
  }), options.operationId);
  const signals = schemaValid === null ? [] : [deterministicSignal(record.runId, SCHEMA_VALID_METRIC, schemaValid ? 1 : 0)];
  const storeError = await appendRunRecord(record, options.runStore, signals);
  await reporter?.ended(record);
  if (storeError === undefined) return response;
  const result: LlmResponse = { ...response, errors: withStoreError(response.errors, storeError) };
  validateResponse(result);
  return result;
}

/**
 * Deliver `call-ended` for a call that rejects without a run record, which only a defect of an injected provider or
 * tool causes. A call that already delivered it is left alone.
 */
export async function endWithoutRecord(reporter: CallReporter, run: RunContext, error: unknown): Promise<void> {
  const failure = error instanceof LlmFailure ? error : new LlmFailure('PROVIDER_REQUEST_FAILED', 'provider', 'The completion failed.');
  await reporter.ended({ ...run.fields(), status: failureStatus(failure), errorCodes: [failure.code] });
}

/** The response of a call whose `operationId` llm does not carry or whose `tags` no run record can hold: refused before anything else is done. */
function optionsRefusal(options: CompletionOptions, run: RunContext): LlmResponse | undefined {
  const message = options.operationId !== undefined && !isOperationId(options.operationId) ? 'operationId must be a non-empty string.'
    : options.tags !== undefined && !isTags(options.tags) ? INVALID_TAGS_MESSAGE
      : undefined;
  if (message === undefined) return undefined;
  const result = response(run, 'input_invalid', null, 0, 0, [errorFromFailure(new LlmFailure('REQUEST_INVALID', 'request', message))]);
  emitDebug(options.debug, 'llm.response', result);
  return result;
}

export async function complete(request: LlmRequest | unknown, options: CompletionOptions = {}): Promise<LlmResponse> {
  const run = new RunContext();
  const reporter = new CallReporter(options.observer, run.runId, options.operationId);
  // Taken before the first await: a later change of the caller's object has no effect on the call.
  const callerLimit = copyCallerLimit(options.remainingBudget);
  await reporter.started();
  try {
    const result = optionsRefusal(options, run) ?? (request && typeof request === 'object' && 'toolOptions' in request && (request as { toolOptions?: unknown }).toolOptions !== undefined
      ? await completeToolInternal(request, options, callerLimit, run, reporter)
      : await completeV1Internal(request, options, callerLimit, run, reporter));
    return await recordRun(result, run, options, reporter);
  } catch (error) {
    await endWithoutRecord(reporter, run, error);
    throw error;
  }
}
