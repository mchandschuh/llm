import { rm } from 'node:fs/promises';
import { resolveRequestDirectories } from './requests-config.js';
import { loadRequestDirectory, locateRequest, type RequestDirectoryAssets } from './request-directory.js';
import { constructRequestParameters } from './request-parameters.js';
import { materializeParameterFiles } from './request-parameter-files.js';
import { runParameterValidators } from './request-parameter-validation.js';
import { substituteRequestVariables } from './request-variables.js';
import { RunContext } from './complete.js';
import { normalizeRequest } from './normalize.js';
import { composeRequestPrompt } from './prompt.js';
import { variantDigest, VARIANT_SCHEMA, type RequestVariant, type VariantInputs } from './variant.js';
import { createProvider } from './providers.js';
import { parseSchema, assertMatchesSchema } from './schema.js';
import { boundedMessage, LlmFailure } from './errors.js';
import type {
  CompleteRequestOptions,
  CompleteRequestResult,
  JsonObject,
  LlmRequest,
  LlmProvider,
  ProviderCompletionRequest,
} from './types.js';

function requestFailure(message: string): LlmFailure {
  return new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(`The dynamic request could not be completed. ${message}`));
}

function replaceValue(value: unknown, parameters: JsonObject): unknown {
  if (typeof value === 'string') return substituteRequestVariables(value, parameters);
  if (Array.isArray(value)) return value.map((item) => replaceValue(item, parameters));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, replaceValue(child, parameters)]));
  }
  return value;
}

function replaceAsset<T>(asset: { readonly path: string; readonly value: T } | undefined, parameters: JsonObject): T | undefined {
  return asset === undefined ? undefined : replaceValue(asset.value, parameters) as T;
}

function requestSettings(defaults: JsonObject | undefined, overrides: CompleteRequestOptions['settings'] = {}): Pick<LlmRequest, 'provider' | 'model' | 'thinking' | 'maxFailedAttempts' | 'maxIterations'> {
  const value = { ...(defaults ?? {}), ...overrides };
  const provider = value.provider;
  const model = value.model;
  const thinking = value.thinking;
  const maxFailedAttempts = value.maxFailedAttempts;
  const maxIterations = value.maxIterations;
  if (provider !== undefined && typeof provider !== 'string') throw requestFailure('defaults.provider must be a string.');
  if (model !== undefined && typeof model !== 'string') throw requestFailure('defaults.model must be a string.');
  if (thinking !== undefined && !['minimal', 'low', 'medium', 'high', 'xhigh'].includes(String(thinking))) throw requestFailure('defaults.thinking is invalid.');
  if (maxFailedAttempts !== undefined && (typeof maxFailedAttempts !== 'number' || !Number.isInteger(maxFailedAttempts) || maxFailedAttempts < 0 || maxFailedAttempts > 10)) throw requestFailure('defaults.maxFailedAttempts is invalid.');
  if (maxIterations !== undefined && (typeof maxIterations !== 'number' || !Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 10)) throw requestFailure('defaults.maxIterations is invalid.');
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking: thinking as LlmRequest['thinking'] }),
    ...(typeof maxFailedAttempts !== 'number' ? {} : { maxFailedAttempts }),
    ...(typeof maxIterations !== 'number' ? {} : { maxIterations }),
  };
}

function taskAndSchemas(assets: RequestDirectoryAssets, parameters: JsonObject): Pick<LlmRequest, 'task' | 'systemPrompt' | 'taskSchema' | 'outputSchema'> {
  const task = replaceValue(assets.task.value, parameters);
  const systemPrompt = assets.systemPrompt === undefined ? null : substituteRequestVariables(assets.systemPrompt.value, parameters);
  const taskSchema = replaceAsset(assets.taskSchema, parameters);
  const outputSchema = replaceAsset(assets.outputSchema, parameters);
  if (!task || (typeof task !== 'string' && (typeof task !== 'object' || Array.isArray(task)))) throw requestFailure('The substituted task is invalid.');
  if (taskSchema !== undefined) {
    try {
      const loaded = parseSchema(taskSchema, assets.taskSchema?.path);
      assertMatchesSchema(task, loaded, 'TASK_SCHEMA_VALIDATION_FAILED', 'request');
    } catch (error) {
      if (error instanceof LlmFailure) throw error;
      throw requestFailure('The substituted task does not satisfy taskSchema.');
    }
  }
  if (outputSchema !== undefined) parseSchema(outputSchema, assets.outputSchema?.path);
  return {
    task: task as LlmRequest['task'],
    systemPrompt,
    ...(taskSchema === undefined ? {} : { taskSchema }),
    ...(outputSchema === undefined ? {} : { outputSchema }),
  };
}

function providerFor(options: CompleteRequestOptions, providerName: string): LlmProvider {
  return options.provider ?? createProvider(providerName);
}

/** Load one request bundle, construct its parameters, and run its validation functions. */
async function loadRequest(options: CompleteRequestOptions) {
  // The one configured directory that holds this request; its schemas resolve only within it.
  const requestsDirectory = options.requestsDirectory
    ?? await locateRequest(await resolveRequestDirectories({ applicationSourceDirectory: options.configurationRoot }), options.requestName);
  const loaded = await loadRequestDirectory(requestsDirectory, options.requestName);
  const defaults = replaceAsset(loaded.assets.defaults, {}) as JsonObject | undefined;
  const parameters = constructRequestParameters({
    schema: loaded.assets.parametersSchema?.value,
    schemaPath: loaded.assets.parametersSchema?.path,
    defaults: defaults?.parameters && typeof defaults.parameters === 'object' && !Array.isArray(defaults.parameters) ? defaults.parameters as JsonObject : undefined,
    parameters: options.parameters,
    assignments: options.assignments,
    schemaRoots: [requestsDirectory],
  });
  await runParameterValidators(loaded.assets.parametersSchema?.value, parameters, {
    name: options.requestName,
    directory: loaded.requestDirectory,
  });
  return { loaded, defaults, parameters };
}

/** The request a resolved bundle asks, with parameters substituted into its assets. */
function bundleRequest(
  { loaded, defaults, parameters }: Awaited<ReturnType<typeof loadRequest>>,
  settings: CompleteRequestOptions['settings'],
): LlmRequest {
  return {
    schema: 'https://schemas.handschuh.dev/llm/request/v1',
    ...requestSettings(defaults, settings),
    ...taskAndSchemas(loaded.assets, parameters),
  };
}

/**
 * Resolve the variant of one request bundle without a provider: everything a
 * run resolves before provider delegation except the files that file parameters
 * name, which are inputs and not part of the variant. The templates and the
 * output schema are the loaded assets, before parameter substitution; the
 * settings are the ones a run would use.
 */
export async function resolveRequestVariant(options: CompleteRequestOptions): Promise<RequestVariant> {
  const resolved = await loadRequest(options);
  const { assets, requestDirectory } = resolved.loaded;
  const normalized = await normalizeRequest(bundleRequest(resolved, options.settings), { configurationRoot: requestDirectory });
  const inputs: VariantInputs = {
    promptTemplate: assets.task.value,
    systemPrompt: assets.systemPrompt?.value ?? null,
    outputSchema: assets.outputSchema?.value ?? null,
    provider: normalized.provider,
    model: normalized.model,
    thinking: normalized.thinking,
    tools: normalized.toolOptions?.tools ?? [],
    limits: {
      maxFailedAttempts: normalized.maxFailedAttempts,
      maxIterations: normalized.maxIterations,
      maxToolRounds: normalized.toolOptions?.maxRounds ?? null,
      maxToolCalls: normalized.toolOptions?.maxCalls ?? null,
    },
  };
  return { schema: VARIANT_SCHEMA, digest: variantDigest(inputs), ...inputs };
}

/**
 * Resolve one request bundle and make exactly one raw provider delegation.
 * Runtime retries, output correction, and terminal response envelopes remain
 * owned by `complete`; this boundary returns the provider-neutral raw result
 * (including the provider's `report`) with the run fields of the call. A call
 * that fails rejects with its error and returns no run fields.
 */
export async function completeRequest(options: CompleteRequestOptions): Promise<CompleteRequestResult> {
  const run = new RunContext();
  const resolved = await loadRequest(options);
  const { loaded, parameters } = resolved;
  const declaredFiles = await materializeParameterFiles(loaded.assets.parametersSchema?.value, parameters);
  try {
    const normalized = await normalizeRequest(bundleRequest(resolved, options.settings), {
      configurationRoot: loaded.requestDirectory,
      files: [...declaredFiles.files, ...(options.files ?? [])],
    });
    run.identify(normalized.provider, normalized.model);
    const provider = providerFor(options, normalized.provider);
    if (provider.validate) {
      const validation = await provider.validate({ provider: normalized.provider, credentials: normalized.credentials });
      if (!validation.success) throw requestFailure(validation.errors[0]?.message ?? 'Provider configuration validation failed.');
    }
    const providerRequest: ProviderCompletionRequest = {
      provider: normalized.provider,
      model: normalized.model,
      thinking: normalized.thinking,
      ...(normalized.systemPrompt.value === null ? {} : { systemPrompt: normalized.systemPrompt.value }),
      llmPrompt: composeRequestPrompt(normalized),
      task: normalized.task,
      ...(normalized.taskSchema === undefined ? {} : { taskSchema: normalized.taskSchema }),
      ...(normalized.outputSchema === undefined ? {} : { outputSchema: normalized.outputSchema }),
      messages: normalized.messages,
      files: normalized.files,
      ...(normalized.credentials === undefined ? {} : { credentials: normalized.credentials }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };
    const result = await provider.complete(providerRequest);
    run.record(result.report);
    return { ...result, ...run.fields() };
  } finally {
    if (declaredFiles.temporaryRoot !== undefined) {
      await rm(declaredFiles.temporaryRoot, { recursive: true, force: true });
    }
  }
}