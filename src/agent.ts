import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { complete } from './complete.js';
import type { DebugSink } from './debug.js';
import { boundedMessage } from './errors.js';
import { REQUEST_SCHEMA } from './types.js';
import type { LlmAssistantMessage, LlmChatMessage, LlmProvider, ToolCall, ToolCalls, ToolDefinition, ToolInvoker } from './types.js';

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

/**
 * Runs the bounded loop of one agent run and reports it as an agent-run/v1 document.
 *
 * A round is one completion call, offering the tools and not performing them, and
 * the tool calls its reply returns, which the invoker performs before the next
 * round. The loop stops at the model's final answer, after `maxRounds` rounds
 * (the tool calls of the last round are performed first), or at a failure.
 */
export async function runAgent(options: AgentRunOptions): Promise<AgentRun> {
  const maxRounds = options.maxRounds ?? DEFAULT_MAX_ROUNDS;
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new Error('maxRounds must be a positive integer');
  const offered = new Set(options.tools.map((tool) => tool.name));
  const signal = new AbortController().signal;
  // The first user message is carried by the prompt of the completion call; the history keeps the turns after it.
  const history: LlmChatMessage[] = [
    { role: 'system', content: options.systemPrompt ?? DEFAULT_AGENT_SYSTEM_PROMPT },
    { role: 'user', content: options.prompt },
  ];
  let rounds = 0;
  let toolCalls = 0;
  try {
    while (rounds < maxRounds) {
      const captured: { assistant?: LlmAssistantMessage } = {};
      const response = await complete(
        // The system prompt travels in the history only, so that it is never read as the path of a file.
        { schema: REQUEST_SCHEMA, task: options.prompt, systemPrompt: null, toolOptions: { tools: options.tools, autoInvoke: false } },
        {
          provider: options.provider,
          debug: options.debug,
          conversationHistory: history.slice(),
          messageSink: (message) => {
            if (message.role === 'assistant') captured.assistant = message;
          },
        },
      );
      if (response.status === 'success' && typeof response.output?.value === 'string') {
        return document('final_answer', rounds + 1, toolCalls, response.output.value, []);
      }
      if (response.status !== 'tool_calls_pending') {
        return failureDocument(rounds, toolCalls, response.errors.map((error) => ({ code: error.code, message: error.message })), `The completion ended with status ${response.status}.`);
      }
      rounds += 1;
      const calls = (response.output?.value as { readonly tool_calls: ToolCalls }).tool_calls;
      history.push(captured.assistant ?? { role: 'assistant', content: null, toolCalls: calls.flat() });
      const performed = await performToolCalls(calls, offered, options.invoker, rounds, signal);
      toolCalls += performed.count;
      history.push(...performed.messages);
    }
    return document('max_rounds', rounds, toolCalls, null, []);
  } catch (error) {
    return failureDocument(rounds, toolCalls, [], error instanceof Error ? error.message : 'The agent run failed.');
  }
}
