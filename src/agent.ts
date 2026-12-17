import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { complete } from './complete.js';
import type { DebugSink } from './debug.js';
import { boundedMessage } from './errors.js';
import { resolveRunStore, type RunStore } from './run-store.js';
import { REQUEST_SCHEMA } from './types.js';
import type { LlmAssistantMessage, LlmChatMessage, LlmProvider, TaskValue, Thinking, ToolCall, ToolCalls, ToolDefinition, ToolInvoker } from './types.js';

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

export interface AgentRunOptions {
  /** The task of the run, given as the prompt of the first completion call. */
  readonly prompt: string;
  /** The system prompt of every completion call; `DEFAULT_AGENT_SYSTEM_PROMPT` when omitted. */
  readonly systemPrompt?: string;
  /** The tools the model is offered, and the only ones the loop performs. */
  readonly tools: readonly ToolDefinition[];
  /** Performs the tool calls the model returns. */
  readonly invoker: ToolInvoker;
  /** The most rounds to run; `DEFAULT_MAX_ROUNDS` when omitted. */
  readonly maxRounds?: number;
  readonly provider?: LlmProvider;
  readonly debug?: DebugSink;
}

/** Throws when the document breaks agent-run/v1: a defect of this module, never of the run. */
export function assertAgentRun(run: AgentRun): AgentRun {
  if (!agentRunValidator(run)) {
    const details = (agentRunValidator.errors ?? []).slice(0, 10).map((error) => `${error.instancePath || '/'} ${error.message ?? 'is invalid'}`).join('; ');
    throw new Error(`Internal agent-run contract failure: ${details}`);
  }
  return run;
}

function document(stopReason: AgentStopReason, rounds: number, toolCalls: number, output: string | null, errors: readonly { readonly code: string; readonly message: string }[]): AgentRun {
  return assertAgentRun({ schema: AGENT_RUN_SCHEMA, runId: randomUUID(), stopReason, rounds, toolCalls, output, errors });
}

function failureDocument(rounds: number, toolCalls: number, errors: readonly { readonly code: string; readonly message: string }[], fallback: string): AgentRun {
  const reported = errors.filter((error) => error.code.length > 0 && error.message.length > 0).slice(0, 10);
  return document('error', rounds, toolCalls, null, reported.length > 0 ? reported : [{ code: 'AGENT_RUN_FAILED', message: boundedMessage(fallback) }]);
}

/** A tool message as the completion loop builds one: the result as JSON, or the bounded error of a rejected call. */
function toolMessage(call: ToolCall, outcome: { readonly value: unknown } | { readonly error: unknown }): LlmChatMessage {
  if ('error' in outcome) {
    const message = outcome.error instanceof Error ? outcome.error.message : 'The tool invocation failed.';
    return { role: 'tool', toolCallId: call.id, content: JSON.stringify({ error: { code: 'TOOL_INVOCATION_FAILED', message: boundedMessage(message).slice(0, 400) } }) };
  }
  return { role: 'tool', toolCallId: call.id, content: JSON.stringify(outcome.value) ?? 'null' };
}

/** Performs every call of every batch, in order, and returns one tool message for each. */
async function performToolCalls(calls: ToolCalls, tools: ReadonlySet<string>, invoker: ToolInvoker, round: number, signal: AbortSignal): Promise<{ readonly messages: LlmChatMessage[]; readonly count: number }> {
  const messages: LlmChatMessage[] = [];
  let count = 0;
  for (const [batchIndex, batch] of calls.entries()) {
    for (const call of batch) {
      if (!tools.has(call.name)) {
        messages.push(toolMessage(call, { error: new Error(`The tool ${call.name} is not offered.`) }));
        continue;
      }
      count += 1;
      try {
        messages.push(toolMessage(call, { value: await invoker.invoke(call, { callId: call.id, toolName: call.name, round, batchIndex, signal }) }));
      } catch (error) {
        messages.push(toolMessage(call, { error }));
      }
    }
  }
  return { messages, count };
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
export function namedRunStore(store: RunStore | undefined, requestName: string): RunStore | undefined {
  let inner = store;
  if (inner === undefined) {
    try {
      inner = resolveRunStore();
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
  /** The request name of every run record the loop appends; no record has one when omitted. */
  readonly requestName?: string;
  /** The run store the records go to; the configured store when omitted. */
  readonly runStore?: RunStore;
  readonly provider?: LlmProvider;
  readonly debug?: DebugSink;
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
  const signal = new AbortController().signal;
  // The first user message is carried by the task of the completion call; the history keeps the turns after it.
  const history: LlmChatMessage[] = [...options.history];
  let rounds = 0;
  let toolCalls = 0;
  let reachedProvider = false;
  const finish = (run: AgentRun): AgentSessionRun => ({ run, history, reachedProvider });
  const runStore = options.requestName === undefined ? options.runStore : namedRunStore(options.runStore, options.requestName);
  const settings = options.settings ?? {};
  try {
    while (rounds < maxRounds) {
      const captured: { assistant?: LlmAssistantMessage } = {};
      const response = await complete(
        // The system prompt travels in the history only, so that it is never read as the path of a file.
        { schema: REQUEST_SCHEMA, task: options.task, systemPrompt: null, ...(settings.provider === undefined ? {} : { provider: settings.provider }), ...(settings.model === undefined ? {} : { model: settings.model }), ...(settings.thinking === undefined ? {} : { thinking: settings.thinking }), toolOptions: { tools: options.tools, autoInvoke: false } },
        {
          provider: options.provider,
          debug: options.debug,
          ...(runStore === undefined ? {} : { runStore }),
          conversationHistory: history.slice(),
          messageSink: (message) => {
            if (message.role === 'assistant') captured.assistant = message;
          },
        },
      );
      if (!BEFORE_PROVIDER.has(response.status)) reachedProvider = true;
      if (response.status === 'success' && typeof response.output?.value === 'string') {
        history.push(captured.assistant ?? { role: 'assistant', content: response.output.value, toolCalls: [] });
        return finish(document('final_answer', rounds + 1, toolCalls, response.output.value, []));
      }
      if (response.status !== 'tool_calls_pending') {
        return finish(failureDocument(rounds, toolCalls, response.errors.map((error) => ({ code: error.code, message: error.message })), `The completion ended with status ${response.status}.`));
      }
      rounds += 1;
      const calls = (response.output?.value as { readonly tool_calls: ToolCalls }).tool_calls;
      history.push(captured.assistant ?? { role: 'assistant', content: null, toolCalls: calls.flat() });
      const performed = await performToolCalls(calls, offered, options.invoker, rounds, signal);
      toolCalls += performed.count;
      history.push(...performed.messages);
    }
    return finish(document('max_rounds', rounds, toolCalls, null, []));
  } catch (error) {
    return finish(failureDocument(rounds, toolCalls, [], error instanceof Error ? error.message : 'The agent run failed.'));
  }
}

/** Runs the bounded loop of one agent run, from the prompt, and reports it as an agent-run/v1 document. */
export async function runAgent(options: AgentRunOptions): Promise<AgentRun> {
  const { run } = await runAgentSession({
    task: options.prompt,
    history: [
      { role: 'system', content: options.systemPrompt ?? DEFAULT_AGENT_SYSTEM_PROMPT },
      { role: 'user', content: options.prompt },
    ],
    tools: options.tools,
    invoker: options.invoker,
    ...(options.maxRounds === undefined ? {} : { maxRounds: options.maxRounds }),
    provider: options.provider,
    debug: options.debug,
  });
  return run;
}
