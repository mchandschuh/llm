import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { AgentReporter, type AgentObserver } from './agent-events.js';
import { agentDigest, type AgentVariantChoice } from './agent-variants.js';
import { complete } from './complete.js';
import type { DebugSink } from './debug.js';
import { boundedMessage } from './errors.js';
import { RUN_RECORD_V4_SCHEMA, RUN_RECORD_V5_SCHEMA, withOperationId, type RunRecord, type ToolCallDetail } from './run-record.js';
import { appendRunRecord, resolveRunStore, type RunStore } from './run-store.js';
import { deterministicSignal, SCHEMA_VALID_METRIC } from './signal.js';
import { REQUEST_SCHEMA } from './types.js';
import type { InlineJsonSchema, LlmAssistantMessage, LlmChatMessage, LlmProvider, RunCost, TaskValue, Thinking, TokenUsage, ToolCall, ToolCalls, ToolDefinition, ToolInvoker } from './types.js';
import { canonicalJson } from './variant.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

export const AGENT_RUN_SCHEMA = 'https://schemas.handschuh.dev/llm/agent-run/v1' as const;

/** The rounds of a run when `--max-rounds` is not given. */
export const DEFAULT_MAX_ROUNDS = 20;

/** The system prompt of a run without `--system`. */
export const DEFAULT_AGENT_SYSTEM_PROMPT = 'You are an agent working in a workspace directory. Use the tools you are offered to inspect and change the workspace as the task requires. When the task is done, give your final answer.' as const;

const agentRunSchemaPath = fileURLToPath(new URL('../schemas/agent-run/v1/agent-run.schema.json', import.meta.url));
const agentRunValidator = (() => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv;
})().compile(JSON.parse(await readFile(agentRunSchemaPath, 'utf8')) as Record<string, unknown>);

export type AgentStopReason = 'final_answer' | 'max_rounds' | 'error';

/** @see schemas/agent-run/v1/agent-run.schema.json */
export interface AgentRun {
  readonly schema: typeof AGENT_RUN_SCHEMA;
  readonly runId: string;
  readonly stopReason: AgentStopReason;
  readonly rounds: number;
  readonly toolCalls: number;
  readonly output: string | null;
  readonly errors: readonly { readonly code: string; readonly message: string }[];
}

/** Throws when the document breaks agent-run/v1: a defect of this module, never of the run. */
export function assertAgentRun(run: AgentRun): AgentRun {
  if (!agentRunValidator(run)) {
    const details = (agentRunValidator.errors ?? []).slice(0, 10).map((error) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`).join('; ');
    throw new Error(`Internal agent-run contract failure: ${details}`);
  }
  return run;
}

function document(runId: string, stopReason: AgentStopReason, rounds: number, toolCalls: number, output: string | null, errors: readonly { readonly code: string; readonly message: string }[]): AgentRun {
  return assertAgentRun({ schema: AGENT_RUN_SCHEMA, runId, stopReason, rounds, toolCalls, output, errors });
}

function failureDocument(runId: string, rounds: number, toolCalls: number, errors: readonly { readonly code: string; readonly message: string }[], fallback: string): AgentRun {
  const reported = errors.filter((error) => error.code.length > 0 && error.message.length > 0).slice(0, 10);
  return document(runId, 'error', rounds, toolCalls, null, reported.length > 0 ? reported : [{ code: 'AGENT_RUN_FAILED', message: boundedMessage(fallback) }]);
}

/** A tool message as the completion loop builds one: the result as JSON, or the bounded error of a rejected call. */
function toolMessage(call: ToolCall, outcome: { readonly value: unknown } | { readonly error: unknown }): LlmChatMessage {
  if ('error' in outcome) {
    const message = outcome.error instanceof Error ? outcome.error.message : 'The tool invocation failed.';
    return { role: 'tool', toolCallId: call.id, content: JSON.stringify({ error: { code: 'TOOL_INVOCATION_FAILED', message: boundedMessage(message).slice(0, 400) } }) };
  }
  return { role: 'tool', toolCallId: call.id, content: JSON.stringify(outcome.value) ?? 'null' };
}

/** The lowercase hexadecimal SHA-256 of the canonical serialization of the arguments of a tool call. */
function argumentsDigest(call: ToolCall): string {
  return createHash('sha256').update(canonicalJson(call.arguments), 'utf8').digest('hex');
}

/**
 * Performs every call of every batch, in order. `ended` is called as each call ends, before the next one starts, with
 * its tool message and, for a call passed to the invoker, its name, the digest of its arguments, whether it resolved
 * or rejected and how long it took: never its arguments or its result. Returns those entries, their number and when
 * the last of those calls ended, before `ended` was called for it.
 */
async function performToolCalls(calls: ToolCalls, tools: ReadonlySet<string>, invoker: ToolInvoker, round: number, signal: AbortSignal, ended: (message: LlmChatMessage, detail?: ToolCallDetail) => Promise<void>): Promise<{ readonly count: number; readonly details: ToolCallDetail[]; readonly endedAt: number | undefined }> {
  const details: ToolCallDetail[] = [];
  let count = 0;
  let endedAt: number | undefined;
  for (const [batchIndex, batch] of calls.entries()) {
    for (const call of batch) {
      if (!tools.has(call.name)) {
        await ended(toolMessage(call, { error: new Error(`The tool ${call.name} is not offered.`) }));
        continue;
      }
      count += 1;
      const started = Date.now();
      let outcome: ToolCallDetail['outcome'] = 'ok';
      let message: LlmChatMessage;
      try {
        message = toolMessage(call, { value: await invoker.invoke(call, { callId: call.id, toolName: call.name, round, batchIndex, signal }) });
      } catch (error) {
        outcome = 'error';
        message = toolMessage(call, { error });
      }
      endedAt = Date.now();
      const detail: ToolCallDetail = { name: call.name, argumentsDigest: argumentsDigest(call), outcome, durationMs: Math.max(0, endedAt - started) };
      details.push(detail);
      await ended(message, detail);
    }
  }
  return { count, details, endedAt };
}

/** The provider settings of every completion call of a run; a member left out is the default of a call without it. */
export interface AgentProviderSettings {
  readonly provider?: string;
  readonly model?: string;
  readonly thinking?: Thinking;
}

/**
 * A run store that appends every record with `requestName` set to `requestName`, over `store` or the configured
 * store. When the configured store cannot be resolved this returns undefined, so that the completion call reports
 * that failure as it does without a name.
 */
export async function namedRunStore(store: RunStore | undefined, requestName: string): Promise<RunStore | undefined> {
  let inner = store;
  if (inner === undefined) {
    try {
      inner = await resolveRunStore();
    } catch {
      return undefined;
    }
  }
  const target = inner;
  return {
    append: (record) => target.append({ ...record, requestName }),
    read: (runId) => target.read(runId),
    iterate: (range) => target.iterate(range),
    ...(typeof target.appendSignal === 'function' ? { appendSignal: (signal: Parameters<NonNullable<RunStore['appendSignal']>>[0]) => target.appendSignal!(signal) } : {}),
    ...(typeof target.readSignals === 'function' ? { readSignals: (runId: string) => target.readSignals!(runId) } : {}),
  };
}

/** The loop of a run that may start from a persisted history, as `llm agent -c` and `llm agent --continue` run it. */
export interface AgentSessionRunOptions {
  /** The task of the first completion request: the first prompt of the session, which the provider carries as the first user message. */
  readonly task: TaskValue;
  /** The messages the run starts from, ending with the user message the run answers. */
  readonly history: readonly LlmChatMessage[];
  readonly tools: readonly ToolDefinition[];
  readonly invoker: ToolInvoker;
  /** The most rounds to run; `DEFAULT_MAX_ROUNDS` when omitted. */
  readonly maxRounds?: number;
  /** The provider, model and thinking of every completion call; those of a call without them when omitted. */
  readonly settings?: AgentProviderSettings;
  /** The executables the invoker may start, which the variant digest covers; none when omitted. */
  readonly allowCommands?: readonly string[];
  /** The JSON Schema the final answer must satisfy; the answer is not checked when omitted. */
  readonly outputSchema?: InlineJsonSchema;
  /** The name and selection of the variant of the agent that runs; none for an agent without variants. */
  readonly variant?: AgentVariantChoice;
  /** The request name of every run record the loop appends; no record has one when omitted. */
  readonly requestName?: string;
  /** The run store the records go to; the configured store when omitted. */
  readonly runStore?: RunStore;
  readonly provider?: LlmProvider;
  readonly debug?: DebugSink;
  /** Cancels the run: passed to every completion call and every tool invocation. */
  readonly signal?: AbortSignal;
  /** Carried by every record of the run. */
  readonly tags?: Readonly<Record<string, string>>;
  /** The caller's operation ID, carried by every record and every event of the run. */
  readonly operationId?: string;
  /** Receives the events of the run, live and in order. */
  readonly observer?: AgentObserver;
  /** Only when true does the observer also receive each message of the history, as it joins it. */
  readonly transcript?: boolean;
}

export interface AgentSessionRun {
  readonly run: AgentRun;
  /** The messages the run started from followed by every message of the run, the last round's included, whatever its stop reason. */
  readonly history: readonly LlmChatMessage[];
  /** Whether a completion call reached the provider; false when the run failed before it, for example on a configuration error. */
  readonly reachedProvider: boolean;
}

/** The statuses of a completion that never reached the provider. */
const BEFORE_PROVIDER: ReadonlySet<string> = new Set(['configuration_error', 'input_invalid', 'budget_exceeded']);

const USAGE_KEYS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const;

/**
 * The store the records of a run go to: `store`, or the configured store, with the request name set when there is one;
 * undefined when the configured store cannot be resolved, so that each completion call reports that failure as it does
 * without a run record of the run.
 */
async function recordingTarget(store: RunStore | undefined, requestName: string | undefined): Promise<RunStore | undefined> {
  if (requestName !== undefined) return namedRunStore(store, requestName);
  if (store !== undefined) return store;
  try {
    return await resolveRunStore();
  } catch {
    return undefined;
  }
}

/**
 * A run store for the completion call of one round: it keeps the one record the call appends instead of writing it,
 * so that the round leaves one record of its own, and takes every read from `target`, which the budgets of the call
 * are checked against.
 */
function capturingStore(target: RunStore): { readonly store: RunStore; readonly captured: () => RunRecord | undefined } {
  let record: RunRecord | undefined;
  return {
    store: {
      append: async (appended) => {
        record = appended;
      },
      read: (runId) => target.read(runId),
      iterate: (range) => target.iterate(range),
    },
    captured: () => record,
  };
}

/** Each token count summed over the records, a member present only when at least one record has it. */
function sumUsage(records: readonly RunRecord[]): TokenUsage {
  const usage: { -readonly [Key in keyof TokenUsage]: number } = {};
  for (const key of USAGE_KEYS) {
    for (const record of records) {
      const value = record.usage[key];
      if (value !== undefined) usage[key] = (usage[key] ?? 0) + value;
    }
  }
  return usage;
}

/** Reported, with the sum of the amounts, only when there is a record and every record reported a cost in one currency. */
function sumCost(records: readonly RunRecord[]): RunCost {
  let amount = 0;
  let currency: string | undefined;
  for (const record of records) {
    if (record.cost.source !== 'reported') return { amount: null, currency: null, source: 'unknown' };
    currency ??= record.cost.currency;
    if (record.cost.currency !== currency) return { amount: null, currency: null, source: 'unknown' };
    amount += record.cost.amount;
  }
  return currency === undefined ? { amount: null, currency: null, source: 'unknown' } : { amount, currency, source: 'reported' };
}

/** The status of the agent run's record, from the document and the round records. */
function agentStatus(run: AgentRun, rounds: readonly RunRecord[]): string {
  if (run.stopReason === 'final_answer') return 'success';
  if (run.stopReason === 'max_rounds') return 'tool_rounds_exhausted';
  const last = rounds.at(-1)?.status;
  return last !== undefined && last !== 'success' && last !== 'tool_calls_pending' ? last : 'provider_error';
}

/**
 * The record of an agent run: the document's outcome and the sums of its round records, as a run-record/v5 document
 * marked `aggregatesChildRuns`, so that budgets count the tokens and cost of the rounds once.
 */
function agentRecord(run: AgentRun, rounds: readonly RunRecord[], variant: RunRecord['variant'], startedAt: string, durationMs: number, tags: Readonly<Record<string, string>> | undefined): RunRecord {
  const first = rounds[0];
  const last = rounds.at(-1);
  return {
    schema: RUN_RECORD_V5_SCHEMA,
    aggregatesChildRuns: true,
    runId: run.runId,
    tags: { ...(tags ?? {}) },
    inputDigest: first?.inputDigest ?? null,
    provider: last?.provider ?? null,
    model: last?.model ?? null,
    attempts: rounds.reduce((sum, record) => sum + record.attempts, 0),
    failedAttempts: rounds.reduce((sum, record) => sum + record.failedAttempts, 0),
    correctionRetries: rounds.reduce((sum, record) => sum + record.correctionRetries, 0),
    toolRounds: rounds.filter((record) => record.status === 'tool_calls_pending').length,
    toolCalls: run.toolCalls,
    stopReason: run.stopReason,
    startedAt,
    durationMs,
    usage: sumUsage(rounds),
    cost: sumCost(rounds),
    status: agentStatus(run, rounds),
    schemaValid: last?.schemaValid ?? null,
    errorCodes: run.errors.map((error) => error.code),
    ...(variant === undefined ? {} : { variant }),
  };
}

/**
 * Appends a record of a run and, when an answer was checked, its `llm.schema_valid` signal. A store that rejects either
 * never changes the run, its document, its output or its exit status: the run reports its own outcome.
 */
async function appendQuietly(target: RunStore, record: RunRecord): Promise<void> {
  const signals = record.schemaValid === null ? [] : [deterministicSignal(record.runId, SCHEMA_VALID_METRIC, record.schemaValid ? 1 : 0)];
  await appendRunRecord(record, target, signals);
}

/**
 * The code of an error of a round. With an output schema and tools, `complete` reports an answer that is not JSON as
 * `OUTPUT_INVALID`; an agent reports it with the code and message a named request has for that failure.
 */
function roundError(error: { readonly code: string; readonly message: string }, outputSchema: InlineJsonSchema | undefined): { readonly code: string; readonly message: string } {
  if (outputSchema !== undefined && error.code === 'OUTPUT_INVALID') return { code: 'OUTPUT_JSON_INVALID', message: 'Provider output was not valid JSON.' };
  return { code: error.code, message: error.message };
}

/**
 * Runs the bounded loop from a given history and reports the run as an agent-run/v1
 * document together with the history it ends with.
 *
 * A round is one completion call, offering the tools and not performing them, and
 * the tool calls its reply returns, which the invoker performs before the next
 * round. The loop stops at the model's final answer, after `maxRounds` rounds
 * (the tool calls of the last round are performed first), or at a failure.
 */
export async function runAgentSession(options: AgentSessionRunOptions): Promise<AgentSessionRun> {
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new Error('maxRounds must be a positive integer');
  const offered = new Set(options.tools.map((tool) => tool.name));
  // Without a caller's signal the tools are given one that never aborts.
  const signal = options.signal ?? new AbortController().signal;
  // The first user message is carried by the task of the completion call; the history keeps the turns after it.
  const history: LlmChatMessage[] = [...options.history];
  const runId = randomUUID();
  const startedAt = new Date();
  let rounds = 0;
  let toolCalls = 0;
  let reachedProvider = false;
  const target = await recordingTarget(options.runStore, options.requestName);
  const roundRecords: RunRecord[] = [];
  const settings = options.settings ?? {};
  const { outputSchema } = options;
  // One digest for the run, of the values the loop uses; every record of the run carries it.
  const first = options.history[0];
  const digest = await agentDigest({
    systemPrompt: first?.role === 'system' ? first.content : null,
    tools: options.tools,
    allowCommands: options.allowCommands ?? [],
    maxRounds,
    outputSchema: outputSchema ?? null,
    ...settings,
  });
  const variant = { digest, ...(options.variant === undefined ? {} : { name: options.variant.name, selection: options.variant.selection }) };
  const reporter = new AgentReporter(options.observer, runId, options.operationId, options.transcript === true);
  /** Every message joins the history here or starts it, so that the transcript is the history. */
  const remember = async (message: LlmChatMessage): Promise<void> => {
    history.push(message);
    await reporter.message(message);
  };
  const loop = async (): Promise<AgentRun> => {
    try {
      for (const message of history) await reporter.message(message);
      while (rounds < maxRounds) {
        const round = rounds + 1;
        const captured: { assistant?: LlmAssistantMessage } = {};
        const capture = target === undefined ? undefined : capturingStore(target);
        const abortedBefore = signal.aborted;
        const response = await complete(
          // The system prompt travels in the history only, so that it is never read as the path of a file.
          { schema: REQUEST_SCHEMA, task: options.task, systemPrompt: null, ...(settings.provider === undefined ? {} : { provider: settings.provider }), ...(settings.model === undefined ? {} : { model: settings.model }), ...(settings.thinking === undefined ? {} : { thinking: settings.thinking }), toolOptions: { tools: options.tools, autoInvoke: false },
            // One iteration: an invalid answer ends the run and is never sent back for a correction.
            ...(outputSchema === undefined ? {} : { outputSchema, maxIterations: 1 }) },
          {
            provider: options.provider,
            debug: options.debug,
            ...(capture === undefined ? {} : { runStore: capture.store }),
            conversationHistory: history.slice(),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.tags === undefined ? {} : { tags: options.tags }),
            ...(options.operationId === undefined ? {} : { operationId: options.operationId }),
            messageSink: (message) => {
              if (message.role === 'assistant') captured.assistant = message;
            },
          },
        );
        const record = capture?.captured();
        // A call cancelled before its first attempt never reached the provider either.
        if (!BEFORE_PROVIDER.has(response.status) && !(response.status === 'cancelled' && (abortedBefore || record?.attempts === 0))) reachedProvider = true;
        // The round ends when its last tool call has ended, or with its completion call when it has none.
        const finishRound = async (details: readonly ToolCallDetail[], endedAt?: number): Promise<void> => {
          const lasted = endedAt === undefined ? response.durationMs : Math.max(response.durationMs, endedAt - Date.parse(response.startedAt));
          if (record !== undefined && target !== undefined) {
            const schema = record.operationId === undefined ? RUN_RECORD_V4_SCHEMA : RUN_RECORD_V5_SCHEMA;
            const errorCodes = record.errorCodes.map((code) => roundError({ code, message: '' }, outputSchema).code);
            const child: RunRecord = { ...record, schema, parentRunId: runId, toolCalls: details.length, durationMs: lasted, toolCallDetails: details, variant, errorCodes };
            roundRecords.push(child);
            await appendQuietly(target, child);
          }
          await reporter.round({ round, roundRunId: response.runId, status: response.status, durationMs: lasted, usage: response.usage, cost: response.cost, toolCalls: details.length });
        };
        // A checked answer is returned parsed; its text is that of the message the call emits.
        const answered = outputSchema === undefined ? response.output?.value : captured.assistant?.content;
        if (response.status === 'success' && typeof answered === 'string') {
          await remember(captured.assistant ?? { role: 'assistant', content: answered, toolCalls: [] });
          await finishRound([]);
          return document(runId, 'final_answer', rounds + 1, toolCalls, answered, []);
        }
        if (response.status !== 'tool_calls_pending') {
          await finishRound([]);
          return failureDocument(runId, rounds, toolCalls, response.errors.map((error) => roundError(error, outputSchema)), `The completion ended with status ${response.status}.`);
        }
        rounds += 1;
        const calls = (response.output?.value as { readonly tool_calls: ToolCalls }).tool_calls;
        await remember(captured.assistant ?? { role: 'assistant', content: null, toolCalls: calls.flat() });
        const performed = await performToolCalls(calls, offered, options.invoker, rounds, signal, async (message, detail) => {
          if (detail !== undefined) await reporter.toolCall(round, detail);
          await remember(message);
        });
        toolCalls += performed.count;
        await finishRound(performed.details, performed.endedAt);
      }
      return document(runId, 'max_rounds', rounds, toolCalls, null, []);
    } catch (error) {
      return failureDocument(runId, rounds, toolCalls, [], error instanceof Error ? error.message : 'The agent run failed.');
    }
  };
  const run = await loop();
  // The record of the run follows the records of its rounds.
  if (target !== undefined) await appendQuietly(target, withOperationId(agentRecord(run, roundRecords, variant, startedAt.toISOString(), Math.max(0, Date.now() - startedAt.getTime()), options.tags), options.operationId));
  return { run, history, reachedProvider };
}
