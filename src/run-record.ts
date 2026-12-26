import { createHash } from 'node:crypto';
import { isOperationId } from './call-events.js';
import { canonicalJson } from './variant.js';
import type { RunCost, RunFields, TokenUsage } from './types.js';

/** @see schemas/run-record/v1/run-record.schema.json */
export const RUN_RECORD_SCHEMA = 'https://schemas.handschuh.dev/llm/run-record/v1' as const;

/** @see schemas/run-record/v2/run-record.schema.json */
export const RUN_RECORD_V2_SCHEMA = 'https://schemas.handschuh.dev/llm/run-record/v2' as const;

/** @see schemas/run-record/v3/run-record.schema.json */
export const RUN_RECORD_V3_SCHEMA = 'https://schemas.handschuh.dev/llm/run-record/v3' as const;

/** @see schemas/run-record/v4/run-record.schema.json */
export const RUN_RECORD_V4_SCHEMA = 'https://schemas.handschuh.dev/llm/run-record/v4' as const;

/** @see schemas/run-record/v5/run-record.schema.json */
export const RUN_RECORD_V5_SCHEMA = 'https://schemas.handschuh.dev/llm/run-record/v5' as const;

/** How the variant of a run was chosen: by the caller (`explicit`), or by the type of the policy that selected it. */
export type VariantSelectionKind = 'explicit' | 'fixed' | 'split';

/**
 * The content a request's data policy stores in a run-record/v3 record: the constructed parameters without the
 * redacted names, and the content the call returned. A member is present only when the policy stores it and the
 * call produced it.
 */
export interface RunRecordContent {
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly output?: string | null;
}

/** One tool call of an agent round as run-record/v4 records it: its digest, never its arguments or its result. */
export interface ToolCallDetail {
  readonly name: string;
  /** The lowercase hexadecimal SHA-256 of the canonical serialization of the call's arguments. */
  readonly argumentsDigest: string;
  readonly outcome: 'ok' | 'error';
  readonly durationMs: number;
}

/**
 * One durable record of one run: a run-record/v1, run-record/v2, run-record/v3, run-record/v4 or run-record/v5
 * document. v2 adds `variant.selection` and is written only for a run of a bundle with a variants file. v3 adds
 * `content` and is written only for a request run whose data policy stores content. v4 adds `toolCallDetails` and is
 * written only as the child record of a round of `llm agent`. v5 holds every member of the versions before it and adds
 * `operationId` and `aggregatesChildRuns`; it is written only for a run with one of those two members. Without `content` a record holds digests, never content: no parameter
 * value, prompt, message, file content, output, tool argument, tool result or credential.
 * @see schemas/run-record/v1/run-record.schema.json
 * @see schemas/run-record/v2/run-record.schema.json
 * @see schemas/run-record/v3/run-record.schema.json
 * @see schemas/run-record/v4/run-record.schema.json
 * @see schemas/run-record/v5/run-record.schema.json
 */
export interface RunRecord {
  readonly schema: typeof RUN_RECORD_SCHEMA | typeof RUN_RECORD_V2_SCHEMA | typeof RUN_RECORD_V3_SCHEMA | typeof RUN_RECORD_V4_SCHEMA | typeof RUN_RECORD_V5_SCHEMA;
  readonly runId: string;
  readonly requestName?: string;
  readonly requestDirectory?: string | null;
  readonly variant?: { readonly digest: string; readonly name?: string; readonly selection?: VariantSelectionKind };
  readonly parentRunId?: string;
  readonly evaluationId?: string;
  readonly tags: Readonly<Record<string, string>>;
  readonly inputDigest: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly attempts: number;
  readonly failedAttempts: number;
  readonly correctionRetries: number;
  readonly toolRounds: number;
  readonly toolCalls: number;
  readonly stopReason: string | null;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly usage: TokenUsage;
  readonly cost: RunCost;
  readonly status: string;
  readonly schemaValid: boolean | null;
  readonly errorCodes: readonly string[];
  /** Only in a run-record/v3 or run-record/v5 document. */
  readonly content?: RunRecordContent;
  /** Only in a run-record/v4 or run-record/v5 document. */
  readonly toolCallDetails?: readonly ToolCallDetail[];
  /** The caller's operation ID. Only in a run-record/v5 document. */
  readonly operationId?: string;
  /** Set on a record whose usage and cost are the sums of its child runs, which budgets count once. Only in a run-record/v5 document. */
  readonly aggregatesChildRuns?: true;
}

/** A run-record/v3 record: a run record that may hold `content`. */
export type RunRecordV3 = RunRecord & { readonly schema: typeof RUN_RECORD_V3_SCHEMA };

/** What a run learns about itself while it runs, beyond the run fields of its response. */
export interface RunTrace {
  /** Provider calls made with a correction prompt. */
  correctionRetries: number;
  /** The decision of the last provider response, when one was returned. */
  stopReason: string | null;
  /** True once a provider output was checked against the request's output schema. */
  outputChecked: boolean;
  /** The digest of the resolved inputs, null until they are resolved. */
  inputDigest: string | null;
}

export function newRunTrace(): RunTrace {
  return { correctionRetries: 0, stopReason: null, outputChecked: false, inputDigest: null };
}

/** The file given to the provider, as far as its digest needs it. */
export interface DigestFile {
  readonly name: string;
  readonly content: string;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * The input digest: the SHA-256 of the canonical serialization of `{ parameters, files }`, where `files` lists
 * the name and the content digest of each file in the order they are given to the provider. Paths are never
 * hashed, because materialized parameter files live in per-run temporary directories.
 */
export function inputDigest(parameters: unknown, files: readonly DigestFile[]): string {
  return sha256(canonicalJson({ parameters, files: files.map((file) => ({ name: file.name, sha256: sha256(file.content) })) }));
}

/** The digest of what a `complete` call or chat turn is asked: its task and messages, and its files. */
export function completionInputDigest(input: { readonly task: unknown; readonly messages: readonly unknown[]; readonly files: readonly DigestFile[] }): string {
  return inputDigest({ task: input.task, messages: input.messages }, input.files);
}

export interface RunRecordInput {
  readonly fields: RunFields;
  readonly status: string;
  readonly errors: readonly { readonly code: string }[];
  readonly attempts: number;
  readonly failedAttempts: number;
  readonly toolRounds: number;
  readonly toolCalls: number;
  readonly trace: RunTrace;
  readonly schemaValid: boolean | null;
  readonly tags?: Readonly<Record<string, string>>;
  readonly requestName?: string;
  readonly requestDirectory?: string | null;
  readonly variantDigest?: string;
  /** The evaluation the run belongs to; set only for the case runs of `llm eval`. */
  readonly evaluationId?: string;
  /** The run this run evaluates; set only for the evaluator runs of `llm eval`. */
  readonly parentRunId?: string;
}

/** What `complete`, `completeRequest` and `runAgent` say when they refuse the `tags` of a call. */
export const INVALID_TAGS_MESSAGE = 'tags must be a plain object with non-empty names and string values.';

/** Whether a run record can hold the value as its `tags`: a plain object with non-empty names and string values. */
export function isTags(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) return false;
  return Object.entries(value).every(([name, tag]) => name !== '' && typeof tag === 'string');
}

/** Build the record of one run from its run fields and counters. */
export function buildRunRecord(input: RunRecordInput): RunRecord {
  const { fields } = input;
  return {
    schema: RUN_RECORD_SCHEMA,
    runId: fields.runId,
    ...(input.requestName === undefined ? {} : { requestName: input.requestName }),
    ...(input.requestDirectory === undefined ? {} : { requestDirectory: input.requestDirectory }),
    ...(input.variantDigest === undefined ? {} : { variant: { digest: input.variantDigest } }),
    ...(input.parentRunId === undefined ? {} : { parentRunId: input.parentRunId }),
    ...(input.evaluationId === undefined ? {} : { evaluationId: input.evaluationId }),
    tags: { ...(input.tags ?? {}) },
    inputDigest: input.trace.inputDigest,
    provider: fields.provider,
    model: fields.model,
    attempts: input.attempts,
    failedAttempts: input.failedAttempts,
    correctionRetries: input.trace.correctionRetries,
    toolRounds: input.toolRounds,
    toolCalls: input.toolCalls,
    stopReason: input.trace.stopReason,
    startedAt: fields.startedAt,
    durationMs: fields.durationMs,
    usage: { ...fields.usage },
    cost: fields.cost,
    status: input.status,
    schemaValid: input.schemaValid,
    errorCodes: input.errors.map((error) => error.code),
  };
}

/**
 * The record with the caller's operation ID, as a run-record/v5 document; unchanged without a valid one. Applied last,
 * after the members that make a record run-record/v2 or run-record/v3, all of which run-record/v5 holds.
 */
export function withOperationId(record: RunRecord, operationId: unknown): RunRecord {
  return isOperationId(operationId) ? { ...record, schema: RUN_RECORD_V5_SCHEMA, operationId } : record;
}

/** The decision of a provider response as a stop reason: a non-empty string, otherwise null. */
export function stopReasonOf(decision: unknown): string | null {
  return typeof decision === 'string' && decision.length > 0 ? decision : null;
}
