// The life of an agent run as its caller follows it (WI-0071): one event per tool call and per round, without content,
// and, only for a call that opts in, one event per message of the run.
import { isOperationId } from './call-events.js';
import type { ToolCallDetail } from './run-record.js';
import type { LlmChatMessage, ResponseStatus, RunCost, TokenUsage } from './types.js';

/** @see schemas/agent-event/v1/agent-event.schema.json */
export const AGENT_EVENT_SCHEMA = 'https://schemas.handschuh.dev/llm/agent-event/v1' as const;

export interface AgentEventBase {
  readonly schema: typeof AGENT_EVENT_SCHEMA;
  /** The `runId` of the agent run: that of its document and of its own run record. */
  readonly runId: string;
  /** The caller's `operationId`, or null without a valid one. */
  readonly operationId: string | null;
  /** When the event was delivered, as an RFC 3339 timestamp; never earlier than that of the event before it. */
  readonly at: string;
}

/**
 * One event of an agent run. A run delivers one `tool-call` event for each tool call it performs, when the call has
 * ended, and one `round` event for each round, when the round has ended. Neither holds content. A `message` event, one
 * message of the history of the run, is delivered only to a call with `transcript: true`.
 * @see schemas/agent-event/v1/agent-event.schema.json
 */
export type AgentEvent =
  | (AgentEventBase & {
    readonly type: 'tool-call';
    /** The number of the round, counted from 1 over the completion calls of the run. */
    readonly round: number;
    readonly name: string;
    /** The lowercase hexadecimal SHA-256 of the canonical serialization of the call's arguments. */
    readonly argumentsDigest: string;
    readonly outcome: ToolCallDetail['outcome'];
    readonly durationMs: number;
  })
  | (AgentEventBase & {
    readonly type: 'round';
    readonly round: number;
    /** The `runId` of the run record of the round. */
    readonly roundRunId: string;
    readonly status: ResponseStatus;
    readonly durationMs: number;
    readonly usage: TokenUsage;
    readonly cost: RunCost;
    readonly toolCalls: number;
  })
  | (AgentEventBase & { readonly type: 'message'; readonly message: LlmChatMessage });

/**
 * Receives each event of an agent run, live and in order. llm waits for a returned promise to settle before the run
 * continues. An observer that throws or rejects changes nothing about the run.
 */
export type AgentObserver = (event: AgentEvent) => void | Promise<void>;

type EventBody = AgentEvent extends infer Event ? Event extends AgentEvent ? Omit<Event, keyof AgentEventBase> : never : never;

/** Delivers the events of one agent run to its observer. */
export class AgentReporter {
  private lastAt = 0;
  private readonly operationId: string | null;

  constructor(private readonly observer: AgentObserver | undefined, private readonly runId: string, operationId: unknown, private readonly transcript: boolean) {
    this.operationId = isOperationId(operationId) ? operationId : null;
  }

  toolCall(round: number, detail: ToolCallDetail): Promise<void> {
    return this.emit({ type: 'tool-call', round, name: detail.name, argumentsDigest: detail.argumentsDigest, outcome: detail.outcome, durationMs: detail.durationMs });
  }

  round(body: Omit<Extract<AgentEvent, { type: 'round' }>, keyof AgentEventBase | 'type'>): Promise<void> {
    return this.emit({ type: 'round', ...body });
  }

  /** Delivers nothing unless the call asked for the transcript. */
  async message(message: LlmChatMessage): Promise<void> {
    if (this.transcript) await this.emit({ type: 'message', message });
  }

  private async emit(body: EventBody): Promise<void> {
    if (this.observer === undefined) return;
    this.lastAt = Math.max(Date.now(), this.lastAt);
    const { type, ...members } = body;
    try {
      // A copy: an observer that changes what it receives changes neither the history of the run nor its records.
      const event = structuredClone({ schema: AGENT_EVENT_SCHEMA, type, runId: this.runId, operationId: this.operationId, at: new Date(this.lastAt).toISOString(), ...members }) as AgentEvent;
      await this.observer(event);
    } catch {
      // An observer that fails changes nothing about the run.
    }
  }
}
