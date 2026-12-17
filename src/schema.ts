import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { boundedMessage, LlmFailure } from './errors.js';
import type { InlineJsonSchema, LlmResponse } from './types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

const requestSchemaPath = fileURLToPath(new URL('../schemas/request/v1/request.schema.json', import.meta.url));
const responseSchemaPathValue = fileURLToPath(new URL('../schemas/response/v2/response.schema.json', import.meta.url));
const runRecordSchemaPath = fileURLToPath(new URL('../schemas/run-record/v1/run-record.schema.json', import.meta.url));
const requestVariantsSchemaPath = fileURLToPath(new URL('../schemas/request-variants/v1/request-variants.schema.json', import.meta.url));
const signalSchemaPath = fileURLToPath(new URL('../schemas/signal/v1/signal.schema.json', import.meta.url));
const requestSchema = JSON.parse(await readFile(requestSchemaPath, 'utf8')) as Record<string, unknown>;
const responseSchema = JSON.parse(await readFile(responseSchemaPathValue, 'utf8')) as Record<string, unknown>;

function createSchemaValidator(): Ajv2020 {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  return ajv;
}

const requestValidator = createSchemaValidator().compile(requestSchema);
const responseValidator = createSchemaValidator().compile(responseSchema);
const runRecordSchema = JSON.parse(await readFile(runRecordSchemaPath, 'utf8')) as Record<string, unknown>;
const runRecordValidator = createSchemaValidator().compile(runRecordSchema);
const signalSchema = JSON.parse(await readFile(signalSchemaPath, 'utf8')) as Record<string, unknown>;
const signalValidator = createSchemaValidator().compile(signalSchema);

const requestVariantsSchema = JSON.parse(await readFile(requestVariantsSchemaPath, 'utf8')) as Record<string, unknown>;
const requestVariantsValidator = createSchemaValidator().compile(requestVariantsSchema);

export interface SchemaValidationError {
  readonly instancePath: string;
  readonly message: string;
}

function validationErrors(errors: ErrorObject[] | null | undefined): SchemaValidationError[] {
  return (errors ?? []).slice(0, 10).map((error) => ({
    instancePath: error.instancePath,
    message: error.message ?? 'Schema validation failed.',
  }));
}

export function assertRequestShape(value: unknown): asserts value is Record<string, unknown> {
  if (!requestValidator(value)) {
    throw new LlmFailure('REQUEST_INVALID', 'request', `Request validation failed: ${validationErrors(requestValidator.errors).map((error) => `${error.instancePath || '/'} ${error.message}`).join('; ')}`);
  }
}

export function validateResponse(value: LlmResponse): void {
  if (!responseValidator(value)) {
    throw new Error(`Internal response contract failure: ${validationErrors(responseValidator.errors).map((error) => `${error.instancePath || '/'} ${error.message}`).join('; ')}`);
  }
}

/** The reasons `value` is not a run-record/v1 document, or an empty list when it is one. */
export function runRecordProblems(value: unknown): string[] {
  if (runRecordValidator(value)) return [];
  return validationErrors(runRecordValidator.errors).map((error) => `${error.instancePath || '/'} ${error.message}`);
}

/** The reasons `value` is not a request-variants/v1 document, or an empty list when it is one. */
export function requestVariantsProblems(value: unknown): string[] {
  if (requestVariantsValidator(value)) return [];
  return validationErrors(requestVariantsValidator.errors).map((error) => `${error.instancePath || '/'} ${error.message}`);
}

/** The reasons `value` is not a signal/v1 document, or an empty list when it is one. */
export function signalProblems(value: unknown): string[] {
  const problems = signalValidator(value) ? [] : validationErrors(signalValidator.errors).map((error) => `${error.instancePath || '/'} ${error.message}`);
  // JSON has no NaN or Infinity: such a value would be stored as null, which a later read rejects.
  const member = value !== null && typeof value === 'object' ? (value as { value?: unknown }).value : undefined;
  if (typeof member === 'number' && !Number.isFinite(member)) problems.push('/value must be a finite number');
  return problems;
}

export interface LoadedSchema {
  readonly schema: Record<string, unknown>;
  readonly name: string;
  readonly path?: string;
  readonly validator: ValidateFunction;
}

export function parseSchema(source: string | InlineJsonSchema, path?: string): LoadedSchema {
  let parsed: unknown;
  if (typeof source === 'string') {
    try {
      parsed = JSON.parse(source);
    } catch {
      throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'A configured JSON Schema is not valid JSON.');
    }
  } else {
    parsed = source;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'A configured JSON Schema must be a JSON object.');
  }
  try {
    const schema = parsed as Record<string, unknown>;
    const validator = createSchemaValidator().compile(schema);
    const name = typeof schema.$id === 'string' ? schema.$id : path ?? 'inline-schema';
    return { schema, name, path, validator };
  } catch {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'A configured JSON Schema could not be compiled.');
  }
}

export function assertMatchesSchema(value: unknown, loaded: LoadedSchema, code: 'TASK_SCHEMA_VALIDATION_FAILED' | 'OUTPUT_SCHEMA_VALIDATION_FAILED' | 'TOOL_SCHEMA_VALIDATION_FAILED', phase: 'request' | 'output-validation' | 'tool-validation'): void {
  if (!loaded.validator(value)) {
    const errors = validationErrors(loaded.validator.errors)
      .map((error) => `${error.instancePath || '/'} ${error.message}`)
      .join('; ');
    throw new LlmFailure(code, phase, boundedMessage(`Value does not satisfy the configured schema: ${errors}`));
  }
}

/** Whether `content` parses as JSON and satisfies `loaded`; never throws. */
export function contentSatisfiesSchema(content: string | null, loaded: LoadedSchema): boolean {
  if (content === null) return false;
  try {
    return loaded.validator(JSON.parse(content)) === true;
  } catch {
    return false;
  }
}

export function responseSchemaPath(): string {
  return fileURLToPath(new URL('../schemas/response/v2/response.schema.json', import.meta.url));
}

export function loadResponseSchema(): Record<string, unknown> {
  return responseSchema;
}
