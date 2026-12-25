import { createHash } from 'node:crypto';
import type { InlineJsonSchema, JsonObject, Thinking, ToolDefinition } from './types.js';

/** @see schemas/variant/v1/variant.schema.json */
export const VARIANT_SCHEMA = 'https://schemas.handschuh.dev/llm/variant/v1' as const;

/**
 * The resolved inputs that define how a request is asked. Parameter values are
 * not among them: the templates, the output schema and the task schema are taken
 * before parameter substitution.
 */
export interface VariantInputs {
  /** The text of `<name>.prompt.md`, or the parsed object of `<name>.task.json`. */
  readonly promptTemplate: string | JsonObject;
  readonly systemPrompt: string | null;
  readonly outputSchema: InlineJsonSchema | null;
  /** The parsed object of `<name>.taskSchema.json`; omitted or null when the request has none, and then not hashed. */
  readonly taskSchema?: InlineJsonSchema | null;
  readonly provider: string;
  readonly model: string;
  readonly thinking: Thinking;
  readonly tools: readonly ToolDefinition[];
  readonly limits: {
    readonly maxFailedAttempts: number;
    readonly maxIterations: number;
    /** Null when no tool options are given. */
    readonly maxToolRounds: number | null;
    /** Null when no tool options are given. */
    readonly maxToolCalls: number | null;
    /** The retries of a rejected provider attempt; omitted, as 0, for a request without them. */
    readonly maxProviderRetries?: number;
    /** The correction rounds of an answer that fails the output schema; omitted, as 0, for a request without them. */
    readonly maxCorrectionRounds?: number;
  };
}

/** Whether the two attempt limits are part of the variant: at least one of them is 1 or more. */
export function hashesAttemptLimits(limits: { readonly maxProviderRetries?: number; readonly maxCorrectionRounds?: number }): boolean {
  return (limits.maxProviderRetries ?? 0) >= 1 || (limits.maxCorrectionRounds ?? 0) >= 1;
}

/** The document `llm req <name> --dry-run` prints. */
export interface RequestVariant extends VariantInputs {
  readonly schema: typeof VARIANT_SCHEMA;
  readonly digest: string;
}

/** @see schemas/variant/v2/variant.schema.json */
export const VARIANT_V2_SCHEMA = 'https://schemas.handschuh.dev/llm/variant/v2' as const;

/**
 * The document `llm req <name> --dry-run` prints for a request that declares named variants: the variant
 * inputs of the chosen variant, their digest, and its name, which is not hashed. Internal: it is not
 * exported from the package root.
 */
export interface NamedRequestVariant extends VariantInputs {
  readonly schema: typeof VARIANT_V2_SCHEMA;
  readonly name: string;
  readonly digest: string;
}

/** @see schemas/variant/v3/variant.schema.json */
export const VARIANT_V3_SCHEMA = 'https://schemas.handschuh.dev/llm/variant/v3' as const;

/**
 * The document `llm req <name> --dry-run` prints for a request that has a task schema: the variant inputs with that
 * task schema, their digest, and, for a request that declares named variants, the name of the chosen one, which is not
 * hashed. Internal: it is not exported from the package root.
 */
export interface TaskSchemaRequestVariant extends VariantInputs {
  readonly schema: typeof VARIANT_V3_SCHEMA;
  readonly name?: string;
  readonly digest: string;
  readonly taskSchema: InlineJsonSchema;
}

/** @see schemas/variant/v4/variant.schema.json */
export const VARIANT_V4_SCHEMA = 'https://schemas.handschuh.dev/llm/variant/v4' as const;

/**
 * The document `llm req <name> --dry-run` prints for a request with an attempt limit: the variant inputs with all six
 * limits, their digest, the name of the chosen variant for a request that declares named variants, which is not
 * hashed, and the task schema for a request that has one. Internal: it is not exported from the package root.
 */
export interface LimitedRequestVariant extends VariantInputs {
  readonly schema: typeof VARIANT_V4_SCHEMA;
  readonly name?: string;
  readonly digest: string;
  readonly limits: Required<VariantInputs['limits']>;
}

/**
 * JSON with object members sorted by key in ascending UTF-16 code-unit order at
 * every depth and no whitespace. The text is built member by member because a
 * rebuilt object would list integer-like keys first, in numeric order.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * The variant digest: the lowercase hexadecimal SHA-256 of the UTF-8 bytes of
 * the canonical serialization of the members of `VariantInputs`: nine when
 * `taskSchema` is an object, and eight, without it, when it is omitted or null.
 * `limits` is hashed with its four members, or, when one of the two attempt limits
 * is 1 or more, with six, an omitted attempt limit as 0.
 * Any other member of the argument, such as `schema` or `digest`, is not hashed.
 */
export function variantDigest(inputs: VariantInputs): string {
  const { limits } = inputs;
  const canonical = canonicalJson({
    promptTemplate: inputs.promptTemplate,
    systemPrompt: inputs.systemPrompt ?? null,
    outputSchema: inputs.outputSchema ?? null,
    // Absent rather than null without a task schema, so that such a digest is the eight-member one.
    ...(inputs.taskSchema ? { taskSchema: inputs.taskSchema } : {}),
    provider: inputs.provider,
    model: inputs.model,
    thinking: inputs.thinking,
    tools: inputs.tools ?? [],
    limits: {
      maxFailedAttempts: limits.maxFailedAttempts,
      maxIterations: limits.maxIterations,
      maxToolRounds: limits.maxToolRounds ?? null,
      maxToolCalls: limits.maxToolCalls ?? null,
      // Absent without them, so that such a digest is the four-limit one.
      ...(hashesAttemptLimits(limits) ? { maxProviderRetries: limits.maxProviderRetries ?? 0, maxCorrectionRounds: limits.maxCorrectionRounds ?? 0 } : {}),
    },
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
