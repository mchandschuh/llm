import { createHash } from 'node:crypto';
import { canonicalJson } from './variant.js';
import type { RunCost, RunFields, TokenUsage } from './types.js';

/** @see schemas/run-record/v1/run-record.schema.json */
export const RUN_RECORD_SCHEMA = 'https://schemas.handschuh.dev/llm/run-record/v1' as const;

/** @see schemas/run-record/v2/run-record.schema.json */
export const RUN_RECORD_V2_SCHEMA = 'https://schemas.handschuh.dev/llm/run-record/v2' as const;

/** How the variant of a run was chosen: by the caller (`explicit`), or by the type of the policy that selected it. */
export type VariantSelectionKind = 'explicit' | 'fixed' | 'split';

/**
 * One durable record of one run: a run-record/v1 or a run-record/v2 document. v2 adds `variant.selection` and is
 * written only for a run of a bundle with a variants file. A record holds digests, never content: no parameter
 * value, prompt, message, file content, output or credential.
 * @see schemas/run-record/v1/run-record.schema.json
 * @see schemas/run-record/v2/run-record.schema.json
 */
export interface RunRecord {
  readonly schema: typeof RUN_RECORD_SCHEMA | typeof RUN_RECORD_V2_SCHEMA;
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
}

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

/** The decision of a provider response as a stop reason: a non-empty string, otherwise null. */
export function stopReasonOf(decision: unknown): string | null {
  return typeof decision === 'string' && decision.length > 0 ? decision : null;
}
