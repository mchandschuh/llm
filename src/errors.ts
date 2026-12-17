import type { ErrorCode, ErrorPhase, LlmError, ProviderReport, TokenUsage } from './types.js';

export class LlmFailure extends Error {
  readonly code: ErrorCode;
  readonly phase: ErrorPhase;
  readonly cause?: unknown;
  /** Usage, cost and model of the failed provider call, when the reply that failed had been parsed. */
  readonly report?: ProviderReport;

  constructor(code: ErrorCode, phase: ErrorPhase, message: string, cause?: unknown, report?: ProviderReport) {
    super(message);
    this.name = 'LlmFailure';
    this.code = code;
    this.phase = phase;
    this.cause = cause;
    if (report !== undefined) this.report = report;
  }
}

/** The same failure (code, phase, message and cause unchanged) carrying `report`; `failure` itself when there is none. */
export function failureWithReport(failure: LlmFailure, report: ProviderReport | undefined): LlmFailure {
  return report === undefined ? failure : new LlmFailure(failure.code, failure.phase, failure.message, failure.cause, report);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * The valid part of a provider report: a non-negative integer for each token count, a non-negative finite
 * amount with a non-empty currency for the cost, and a non-empty model. Invalid or missing members are left
 * out, and the result is undefined when no member is valid, so a report never fails a call.
 */
export function sanitizeReport(value: unknown): ProviderReport | undefined {
  if (!isRecord(value)) return undefined;
  const counts: Record<keyof TokenUsage, number | undefined> = {
    inputTokens: undefined,
    outputTokens: undefined,
    cacheReadTokens: undefined,
    cacheWriteTokens: undefined,
  };
  const usage = isRecord(value.usage) ? value.usage : {};
  for (const key of Object.keys(counts) as Array<keyof TokenUsage>) counts[key] = count(usage[key]);
  const usageEntries = Object.entries(counts).filter((entry): entry is [string, number] => entry[1] !== undefined);
  const cost = isRecord(value.cost) ? value.cost : undefined;
  const validCost = cost !== undefined && typeof cost.amount === 'number' && Number.isFinite(cost.amount) && cost.amount >= 0
    && typeof cost.currency === 'string' && cost.currency.length > 0;
  const model = typeof value.model === 'string' && value.model.length > 0 ? value.model : undefined;
  const report: ProviderReport = {
    ...(usageEntries.length === 0 ? {} : { usage: Object.fromEntries(usageEntries) as TokenUsage }),
    ...(validCost ? { cost: { amount: cost.amount as number, currency: cost.currency as string } } : {}),
    ...(model === undefined ? {} : { model }),
  };
  return Object.keys(report).length === 0 ? undefined : report;
}

/** The report a thrown value carries in a `report` property, whatever its class, after the validity rule. */
export function reportOfError(error: unknown): ProviderReport | undefined {
  return isRecord(error) ? sanitizeReport(error.report) : undefined;
}

export function boundedMessage(message: string): string {
  const sanitized = message
    .replace(/(?:api[_-]?key|access[_-]?token|authorization|password|secret)\s*[:=]\s*[^\s,;]+/gi, '[redacted]')
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
  return (sanitized || 'The operation failed.').slice(0, 500);
}

export function errorFromFailure(failure: LlmFailure): LlmError {
  return { code: failure.code, phase: failure.phase, message: boundedMessage(failure.message) };
}

export function genericFailure(code: ErrorCode, phase: ErrorPhase, message: string): LlmFailure {
  return new LlmFailure(code, phase, message);
}
