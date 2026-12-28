import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { boundedMessage, LlmFailure } from './errors.js';
import type { InlineJsonSchema, LlmResponse } from './types.js';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

const requestSchemaPath = fileURLToPath(new URL('../schemas/request/v1/request.schema.json', import.meta.url));
const responseSchemaPathValue = fileURLToPath(new URL('../schemas/response/v3/response.schema.json', import.meta.url));
const runRecordSchemaPath = fileURLToPath(new URL('../schemas/run-record/v1/run-record.schema.json', import.meta.url));
const requestVariantsSchemaPath = fileURLToPath(new URL('../schemas/request-variants/v1/request-variants.schema.json', import.meta.url));
const signalSchemaPath = fileURLToPath(new URL('../schemas/signal/v1/signal.schema.json', import.meta.url));
const runRecordV2SchemaPath = fileURLToPath(new URL('../schemas/run-record/v2/run-record.schema.json', import.meta.url));
const runRecordV3SchemaPath = fileURLToPath(new URL('../schemas/run-record/v3/run-record.schema.json', import.meta.url));
const runRecordV4SchemaPath = fileURLToPath(new URL('../schemas/run-record/v4/run-record.schema.json', import.meta.url));
const runRecordV5SchemaPath = fileURLToPath(new URL('../schemas/run-record/v5/run-record.schema.json', import.meta.url));
const requestVariantsV2SchemaPath = fileURLToPath(new URL('../schemas/request-variants/v2/request-variants.schema.json', import.meta.url));
const requestVariantsV3SchemaPath = fileURLToPath(new URL('../schemas/request-variants/v3/request-variants.schema.json', import.meta.url));
const evalCaseSchemaPath = fileURLToPath(new URL('../schemas/eval-case/v1/eval-case.schema.json', import.meta.url));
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

const evalCaseSchema = JSON.parse(await readFile(evalCaseSchemaPath, 'utf8')) as Record<string, unknown>;
const evalCaseValidator = createSchemaValidator().compile(evalCaseSchema);

const requestVariantsSchema = JSON.parse(await readFile(requestVariantsSchemaPath, 'utf8')) as Record<string, unknown>;
const requestVariantsValidator = createSchemaValidator().compile(requestVariantsSchema);

const runRecordV2Validator = createSchemaValidator().compile(JSON.parse(await readFile(runRecordV2SchemaPath, 'utf8')) as Record<string, unknown>);
const runRecordV3Validator = createSchemaValidator().compile(JSON.parse(await readFile(runRecordV3SchemaPath, 'utf8')) as Record<string, unknown>);
const runRecordV4Validator = createSchemaValidator().compile(JSON.parse(await readFile(runRecordV4SchemaPath, 'utf8')) as Record<string, unknown>);
const runRecordV5Validator = createSchemaValidator().compile(JSON.parse(await readFile(runRecordV5SchemaPath, 'utf8')) as Record<string, unknown>);
const requestVariantsV2Validator = createSchemaValidator().compile(JSON.parse(await readFile(requestVariantsV2SchemaPath, 'utf8')) as Record<string, unknown>);

const requestVariantsV3Validator = createSchemaValidator().compile(JSON.parse(await readFile(requestVariantsV3SchemaPath, 'utf8')) as Record<string, unknown>);

/** The identifier of run-record/v2, which a record names in `schema`. @see schemas/run-record/v2/run-record.schema.json */
const RUN_RECORD_V2_ID = 'https://schemas.handschuh.dev/llm/run-record/v2';
/** The identifier of run-record/v3, which a record names in `schema`. @see schemas/run-record/v3/run-record.schema.json */
const RUN_RECORD_V3_ID = 'https://schemas.handschuh.dev/llm/run-record/v3';
/** The identifier of run-record/v4, which a record names in `schema`. @see schemas/run-record/v4/run-record.schema.json */
const RUN_RECORD_V4_ID = 'https://schemas.handschuh.dev/llm/run-record/v4';

/** The identifier of run-record/v5, which a record names in `schema`. @see schemas/run-record/v5/run-record.schema.json */
const RUN_RECORD_V5_ID = 'https://schemas.handschuh.dev/llm/run-record/v5';
/** The identifier of request-variants/v2. @see schemas/request-variants/v2/request-variants.schema.json */
const REQUEST_VARIANTS_V2_ID = 'https://schemas.handschuh.dev/llm/request-variants/v2';
/** The identifier of request-variants/v3. @see schemas/request-variants/v3/request-variants.schema.json */
const REQUEST_VARIANTS_V3_ID = 'https://schemas.handschuh.dev/llm/request-variants/v3';

function namesSchema(value: unknown, identifier: string): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && (value as { schema?: unknown }).schema === identifier;
}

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

/** The version of the run-record schema a record is validated against: v5, v4, v3 or v2 when it names that version, otherwise v1. */
export function runRecordVersion(value: unknown): 'v1' | 'v2' | 'v3' | 'v4' | 'v5' {
  if (namesSchema(value, RUN_RECORD_V5_ID)) return 'v5';
  if (namesSchema(value, RUN_RECORD_V4_ID)) return 'v4';
  if (namesSchema(value, RUN_RECORD_V3_ID)) return 'v3';
  return namesSchema(value, RUN_RECORD_V2_ID) ? 'v2' : 'v1';
}

/** The reasons `value` is not a valid run record of the version its `schema` names (run-record/v1 unless it names v2, v3, v4 or v5), or an empty list when it is one. */
export function runRecordProblems(value: unknown): string[] {
  const version = runRecordVersion(value);
  const validator = version === 'v5' ? runRecordV5Validator : version === 'v4' ? runRecordV4Validator : version === 'v3' ? runRecordV3Validator : version === 'v2' ? runRecordV2Validator : runRecordValidator;
  if (validator(value)) return [];
  return validationErrors(validator.errors).map((error) => `${error.instancePath || '/'} ${error.message}`);
}

/** The version of the variants-file schema a document is validated against: v3 or v2 when it names that version, otherwise v1. */
export function requestVariantsVersion(value: unknown): 'v1' | 'v2' | 'v3' {
  if (namesSchema(value, REQUEST_VARIANTS_V3_ID)) return 'v3';
  return namesSchema(value, REQUEST_VARIANTS_V2_ID) ? 'v2' : 'v1';
}

/** The reasons `value` is not a valid variants file of the version its `schema` names (request-variants/v1 unless it names v2 or v3), or an empty list when it is one. */
export function requestVariantsProblems(value: unknown): string[] {
  const version = requestVariantsVersion(value);
  const validator = version === 'v3' ? requestVariantsV3Validator : version === 'v2' ? requestVariantsV2Validator : requestVariantsValidator;
  if (validator(value)) return [];
  return validationErrors(validator.errors).map((error) => `${error.instancePath || '/'} ${error.message}`);
}

/** The reasons `value` is not an eval-case/v1 document, or an empty list when it is one. */
export function evalCaseProblems(value: unknown): string[] {
  if (evalCaseValidator(value)) return [];
  return validationErrors(evalCaseValidator.errors).map((error) => `${error.instancePath || '/'} ${error.message}`);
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
    // A truthy `$async` compiles to a validator that returns a promise, which every caller would read as "valid".
    // Ajv marks such a validator with `$async`, which the type of a synchronous one does not declare.
    if ((validator as { readonly $async?: unknown }).$async) throw new Error('asynchronous schema');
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
  return fileURLToPath(new URL('../schemas/response/v3/response.schema.json', import.meta.url));
}

export function loadResponseSchema(): Record<string, unknown> {
  return responseSchema;
}
