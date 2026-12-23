import { sanitizeReport, reportOfError, LlmFailure } from './errors.js';
import type { ProviderCompletionResponse, ProviderReport, ResponseStatus, RunCost, TokenUsage } from './types.js';

/** @see schemas/call-event/v1/call-event.schema.json */
export const CALL_EVENT_SCHEMA = 'https://schemas.handschuh.dev/llm/call-event/v1' as const;

/** How one provider attempt ended: with an answer, with a failure, or without llm knowing whether the provider performed it. */
export type AttemptResult = 'answered' | 'failed' | 'unknown';

/** The one final outcome of a call. */
export type CallOutcome = 'succeeded' | 'failed' | 'cancelled' | 'unknown';

export interface CallEventBase {
  readonly schema: typeof CALL_EVENT_SCHEMA;
  /** The run ID of the response or result of the call and of its run record. */
  readonly runId: string;
  /** The caller's `operationId`, or null without a valid one. */
  readonly operationId: string | null;
  /** When the event was delivered, as an RFC 3339 timestamp; never earlier than that of the event before it. */
  readonly at: string;
}

/**
 * One event of the life of a call. A call delivers `call-started`, then for each provider attempt `attempt-started`
 * and `attempt-ended`, then `call-ended`. No event holds content: no prompt, parameter value, file content, output,
 * tool argument, tool result, credential or error message.
 * @see schemas/call-event/v1/call-event.schema.json
 */
export type CallEvent =
  | (CallEventBase & { readonly type: 'call-started' })
  | (CallEventBase & { readonly type: 'attempt-started'; readonly attempt: number })
  | (CallEventBase & {
    readonly type: 'attempt-ended';
    readonly attempt: number;
    readonly result: AttemptResult;
    readonly durationMs: number;
    readonly usage: TokenUsage;
    readonly cost: RunCost;
  })
  | (CallEventBase & {
    readonly type: 'call-ended';
    readonly outcome: CallOutcome;
    readonly status: ResponseStatus;
    readonly attempts: number;
    readonly durationMs: number;
    readonly usage: TokenUsage;
    readonly cost: RunCost;
    readonly errorCodes: readonly string[];
  });

/**
 * Receives each event of a call, in order. llm waits for a returned promise to settle before it continues. An
 * observer that throws or rejects changes nothing about the call.
 */
export type CallObserver = (event: CallEvent) => void | Promise<void>;

/** Whether a caller's `operationId` is one llm carries: a non-empty string. */
export function isOperationId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** The members of a run record, or of what a record would hold, that `call-ended` repeats. */
export interface EndedCall {
  readonly status: string;
  readonly durationMs: number;
  readonly usage: TokenUsage;
  readonly cost: RunCost;
  readonly errorCodes: readonly string[];
}

type EventBody = CallEvent extends infer Event ? Event extends CallEvent ? Omit<Event, keyof CallEventBase> : never : never;

/**
 * What an attempt that rejected tells llm. A rejection while the signal is aborted, one that is not an `LlmFailure`,
 * and the `PROVIDER_REQUEST_FAILED` both registered providers use for a lost or unreadable answer leave it unknown
 * whether the provider performed the attempt.
 */
function resultOfRejection(error: unknown, signal: AbortSignal | undefined): AttemptResult {
  if (signal?.aborted || !(error instanceof LlmFailure) || error.code === 'PROVIDER_REQUEST_FAILED') return 'unknown';
  return 'failed';
}

/** Delivers the events of one call to its observer and keeps what the final outcome depends on. */
export class CallReporter {
  private attempts = 0;
  /** Whether any attempt of the call ended with the result `unknown`. */
  private anyUnknown = false;
  private lastAt = 0;
  private finished = false;
  private readonly operationId: string | null;

  constructor(private readonly observer: CallObserver | undefined, private readonly runId: string, operationId: unknown) {
    this.operationId = isOperationId(operationId) ? operationId : null;
  }

  started(): Promise<void> {
    return this.emit({ type: 'call-started' });
  }

  /**
   * Make one provider attempt: deliver `attempt-started`, hand the attempt to `send` and deliver `attempt-ended`.
   * Returns undefined, and calls `send` not at all, when the signal aborted while the observer held
   * `attempt-started`. A rejection of `send` is thrown after its `attempt-ended`.
   */
  async attempt(signal: AbortSignal | undefined, send: () => Promise<ProviderCompletionResponse>): Promise<{ readonly response: ProviderCompletionResponse } | undefined> {
    this.attempts += 1;
    const attempt = this.attempts;
    const startMark = performance.now();
    await this.emit({ type: 'attempt-started', attempt });
    if (signal?.aborted) {
      await this.attemptEnded(attempt, startMark, 'failed', undefined);
      return undefined;
    }
    let response: ProviderCompletionResponse;
    try {
      response = await send();
    } catch (error) {
      await this.attemptEnded(attempt, startMark, resultOfRejection(error, signal), reportOfError(error));
      throw error;
    }
    await this.attemptEnded(attempt, startMark, 'answered', sanitizeReport(response?.report));
    return { response };
  }

  /**
   * Deliver `call-ended`, once. The first rule that applies decides the outcome: `succeeded` for status `success` or
   * `tool_calls_pending` (a `completeRequest` that resolves ends with `success`), `unknown` when any attempt has the
   * result `unknown`, `cancelled` for status `cancelled`, otherwise `failed`.
   */
  async ended(call: EndedCall): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    const outcome: CallOutcome = call.status === 'success' || call.status === 'tool_calls_pending' ? 'succeeded'
      : this.anyUnknown ? 'unknown'
        : call.status === 'cancelled' ? 'cancelled'
          : 'failed';
    await this.emit({
      type: 'call-ended',
      outcome,
      status: call.status as ResponseStatus,
      attempts: this.attempts,
      durationMs: call.durationMs,
      usage: { ...call.usage },
      cost: { ...call.cost },
      errorCodes: [...call.errorCodes],
    });
  }

  private async attemptEnded(attempt: number, startMark: number, result: AttemptResult, report: ProviderReport | undefined): Promise<void> {
    if (result === 'unknown') this.anyUnknown = true;
    await this.emit({
      type: 'attempt-ended',
      attempt,
      result,
      durationMs: Math.max(0, Math.round(performance.now() - startMark)),
      usage: { ...report?.usage },
      cost: report?.cost === undefined ? { amount: null, currency: null, source: 'unknown' } : { ...report.cost, source: 'reported' },
    });
  }

  private async emit(body: EventBody): Promise<void> {
    if (this.observer === undefined) return;
    this.lastAt = Math.max(Date.now(), this.lastAt);
    const { type, ...members } = body;
    const event = { schema: CALL_EVENT_SCHEMA, type, runId: this.runId, operationId: this.operationId, at: new Date(this.lastAt).toISOString(), ...members } as CallEvent;
    try {
      await this.observer(event);
    } catch {
      // An observer that fails changes nothing about the call.
    }
  }
}
