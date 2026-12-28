import { rm } from 'node:fs/promises';
import { resolveRequestDirectories } from './requests-config.js';
import { loadRequestDirectory, locateRequest, type LoadedRequestDirectory, type RequestDirectoryAssets } from './request-directory.js';
import { constructRequestParameters } from './request-parameters.js';
import { materializeParameterFiles } from './request-parameter-files.js';
import { runParameterValidators } from './request-parameter-validation.js';
import { substituteRequestVariables } from './request-variables.js';
import { checkBudgets, copyCallerLimit } from './budgets.js';
import { endWithoutRecord, failureStatus, RunContext } from './complete.js';
import { normalizeRequest } from './normalize.js';
import { composeCorrectionPrompt, composeRequestPrompt } from './prompt.js';
import { variantDigest, VARIANT_SCHEMA, VARIANT_V2_SCHEMA, VARIANT_V3_SCHEMA, VARIANT_V4_SCHEMA, hashesAttemptLimits, type LimitedRequestVariant, type NamedRequestVariant, type RequestVariant, type TaskSchemaRequestVariant, type VariantInputs } from './variant.js';
import { chooseRequestVariant, readVariantsFile, type ChosenVariant } from './request-variants.js';
import { createProvider } from './providers.js';
import { parseSchema, assertMatchesSchema, contentSatisfiesSchema } from './schema.js';
import { boundedMessage, LlmFailure, reportOfError } from './errors.js';
import { contentUnderPolicy, resolveDataPolicy, type DataPolicy } from './data-policy.js';
import { appendRunRecord } from './run-store.js';
import { buildRunRecord, inputDigest, INVALID_TAGS_MESSAGE, isTags, RUN_RECORD_V2_SCHEMA, RUN_RECORD_V3_SCHEMA, stopReasonOf, withOperationId, type RunRecord, type VariantSelectionKind } from './run-record.js';
import { CallReporter, isOperationId, type EndedCall } from './call-events.js';
import { deterministicSignal, PARAMETERS_VALID_METRIC, SCHEMA_VALID_METRIC, type Signal } from './signal.js';
import type {
  CompleteRequestOptions,
  CompleteRequestResult,
  JsonObject,
  LlmRequest,
  LlmProvider,
  NormalizedRequest,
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

/** The two limits of a named request on the attempts of one `completeRequest` call; each is 0 when it is not set. */
interface AttemptLimits {
  readonly maxProviderRetries: number;
  readonly maxCorrectionRounds: number;
}

/**
 * The limits from the same sources as the request settings, the later one winning. They are not members of
 * `LlmRequest`, so `complete` never reads them.
 */
function attemptLimits(defaults: JsonObject | undefined, overrides: CompleteRequestOptions['settings'] = {}): AttemptLimits {
  const value: Record<string, unknown> = { ...(defaults ?? {}), ...overrides };
  const limit = (name: keyof AttemptLimits): number => {
    const set = value[name];
    if (set === undefined) return 0;
    if (typeof set !== 'number' || !Number.isInteger(set) || set < 0 || set > 10) throw requestFailure(`defaults.${name} is invalid.`);
    return set;
  };
  return { maxProviderRetries: limit('maxProviderRetries'), maxCorrectionRounds: limit('maxCorrectionRounds') };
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

/** The check behind `schemaValid`: it never changes the call, so a schema that cannot be compiled counts as not satisfied. */
function outputSatisfiesSchema(content: string | null, schema: NonNullable<LlmRequest['outputSchema']>): boolean {
  try {
    return contentSatisfiesSchema(content, parseSchema(schema));
  } catch {
    return false;
  }
}

/** Why an answer that fails the check behind `schemaValid` fails it: it does not parse, or it does not satisfy the schema. */
function outputFailure(content: string, schema: NonNullable<LlmRequest['outputSchema']>): LlmFailure {
  try {
    assertMatchesSchema(JSON.parse(content), parseSchema(schema), 'OUTPUT_SCHEMA_VALIDATION_FAILED', 'output-validation');
  } catch (error) {
    if (error instanceof LlmFailure) return error;
  }
  return new LlmFailure('OUTPUT_JSON_INVALID', 'output-parsing', 'Provider output was not valid JSON.');
}

function providerFor(options: CompleteRequestOptions, providerName: string): LlmProvider {
  return options.provider ?? createProvider(providerName);
}

/** How far a call got with the parameters of its request: not to their construction, into it, or through their validation. */
type ParameterStage = 'none' | 'constructing' | 'valid';

/** What a call learns while its bundle loads; every member is optional. */
interface LoadObserver {
  /** The directory of the bundle, as soon as it is loaded, so a call that fails afterwards can still name it. */
  readonly located?: (requestDirectory: string) => void;
  /** `constructing` before the parameters are constructed and `valid` once they passed every validation. */
  readonly parameterStage?: (stage: 'constructing' | 'valid') => void;
  /** The `defaults.json` object of the bundle, before its parameters are constructed. */
  readonly defaultsLoaded?: (defaults: JsonObject | undefined) => void;
  /** The constructed parameter object, before its validation functions run. */
  readonly parametersConstructed?: (parameters: JsonObject) => void;
}

/** The one configured directory that holds the request of `options`; its schemas resolve only within it. */
async function requestsDirectoryOf(options: Pick<CompleteRequestOptions, 'requestName' | 'requestsDirectory' | 'configurationRoot'>): Promise<string> {
  return options.requestsDirectory
    ?? await locateRequest(await resolveRequestDirectories({ applicationSourceDirectory: options.configurationRoot }), options.requestName);
}

/** Load one request bundle, construct its parameters, and run its validation functions, reporting to `observer`. */
async function loadRequest(options: CompleteRequestOptions, observer: LoadObserver = {}) {
  const located = observer.located ?? (() => undefined);
  const parameterStage = observer.parameterStage ?? (() => undefined);
  const requestsDirectory = await requestsDirectoryOf(options);
  const directory = await loadRequestDirectory(requestsDirectory, options.requestName);
  located(directory.requestDirectory);
  // The variant is chosen before the parameters are constructed, so an unknown name is reported first.
  const variant = await chooseRequestVariant(directory, options.variant);
  const loaded = variant === undefined ? directory : { ...directory, assets: variant.assets };
  const defaults = replaceAsset(loaded.assets.defaults, {}) as JsonObject | undefined;
  observer.defaultsLoaded?.(defaults);
  parameterStage('constructing');
  const parameters = constructRequestParameters({
    schema: loaded.assets.parametersSchema?.value,
    schemaPath: loaded.assets.parametersSchema?.path,
    defaults: defaults?.parameters && typeof defaults.parameters === 'object' && !Array.isArray(defaults.parameters) ? defaults.parameters as JsonObject : undefined,
    parameters: options.parameters,
    assignments: options.assignments,
    schemaRoots: [requestsDirectory],
  });
  observer.parametersConstructed?.(parameters);
  await runParameterValidators(loaded.assets.parametersSchema?.value, parameters, {
    name: options.requestName,
    directory: loaded.requestDirectory,
  });
  parameterStage('valid');
  return { loaded, defaults, parameters, variant };
}

/** The request a resolved bundle asks, with parameters substituted into its assets. */
function bundleRequest(
  { loaded, defaults, parameters, variant }: Awaited<ReturnType<typeof loadRequest>>,
  settings: CompleteRequestOptions['settings'],
): LlmRequest {
  return {
    schema: 'https://schemas.handschuh.dev/llm/request/v1',
    // defaults.json, then the chosen variant, then the caller's explicit settings.
    ...requestSettings(defaults, { ...(variant?.settings ?? {}), ...settings }),
    ...taskAndSchemas(loaded.assets, parameters),
    ...(variant?.toolOptions === undefined ? {} : { toolOptions: variant.toolOptions }),
  };
}

/**
 * Resolve the variant of one request bundle without a provider: everything a
 * run resolves before provider delegation except the files that file parameters
 * name, which are inputs and not part of the variant. The templates, the output
 * schema and the task schema are the loaded assets, before parameter
 * substitution; the settings are the ones a run would use.
 */
export async function resolveRequestVariant(options: CompleteRequestOptions): Promise<RequestVariant | NamedRequestVariant | TaskSchemaRequestVariant | LimitedRequestVariant> {
  const resolved = await loadRequest(options);
  const { assets, requestDirectory } = resolved.loaded;
  const normalized = await normalizeRequest(bundleRequest(resolved, options.settings), { configurationRoot: requestDirectory, literalPromptText: true });
  const inputs = variantInputs(assets, normalized, attemptLimits(resolved.defaults, { ...(resolved.variant?.settings ?? {}), ...options.settings }));
  // A request with a limit prints variant/v4, with the name and the task schema when it has them.
  if (hashesAttemptLimits(inputs.limits)) {
    const name = resolved.variant === undefined ? {} : { name: resolved.variant.name };
    return { schema: VARIANT_V4_SCHEMA, ...name, digest: variantDigest(inputs), ...inputs } as LimitedRequestVariant;
  }
  // A bundle with a task schema prints variant/v3, with the name of the chosen variant when it has a variants file.
  if (inputs.taskSchema) {
    const name = resolved.variant === undefined ? {} : { name: resolved.variant.name };
    return { schema: VARIANT_V3_SCHEMA, ...name, digest: variantDigest(inputs), ...inputs, taskSchema: inputs.taskSchema };
  }
  // A bundle with a variants file prints variant/v2: the name of the chosen variant, which is not hashed.
  if (resolved.variant !== undefined) {
    return { schema: VARIANT_V2_SCHEMA, name: resolved.variant.name, digest: variantDigest(inputs), ...inputs };
  }
  return { schema: VARIANT_SCHEMA, digest: variantDigest(inputs), ...inputs };
}

/**
 * The digest of a loaded bundle, with `chosen` applied when the bundle has a variants file, resolved without parameter
 * values. The variant inputs never depend on a parameter value (templates, the output schema and the task schema are
 * taken before substitution), so the parameters are neither constructed nor validated and the task is a placeholder
 * that only keeps the request well formed. The caller's `settings` override as they do in a `completeRequest` call.
 */
async function digestWithoutParameters(directory: LoadedRequestDirectory, chosen: ChosenVariant | undefined, settings: CompleteRequestOptions['settings']): Promise<string> {
  const assets = chosen?.assets ?? directory.assets;
  const defaults = replaceAsset(assets.defaults, {}) as JsonObject | undefined;
  const overrides = { ...(chosen?.settings ?? {}), ...settings };
  const request: LlmRequest = {
    schema: 'https://schemas.handschuh.dev/llm/request/v1',
    ...requestSettings(defaults, overrides),
    task: {},
    systemPrompt: null,
    ...(chosen?.toolOptions === undefined ? {} : { toolOptions: chosen.toolOptions }),
  };
  const normalized = await normalizeRequest(request, { configurationRoot: directory.requestDirectory });
  return variantDigest(variantInputs(assets, normalized, attemptLimits(defaults, overrides)));
}

/**
 * The variant digest of one named variant of a loaded bundle, resolved without parameter values: the digest that
 * `llm req <name> --dry-run --variant <variant>` prints for valid parameters.
 */
export async function resolveVariantDigest(directory: LoadedRequestDirectory, variant: string): Promise<string> {
  const chosen = await chooseRequestVariant(directory, variant);
  if (chosen === undefined) throw requestFailure(`The request declares no variants.`);
  return digestWithoutParameters(directory, chosen, undefined);
}

/**
 * What `resolveRequestVariantDigests` resolves to: the digest of the variant that a call uses, or, when the request's
 * `split` policy draws the variant, every variant the policy can select, with the weight the variants file gives it.
 */
export type RequestVariantDigests =
  | { readonly digest: string }
  | { readonly variants: readonly { readonly name: string; readonly digest: string; readonly weight: number }[] };

/**
 * The variant digest of a named request without its parameter values. Each option means what it means in
 * `completeRequest`, and `digest` is the `variant.digest` of the run record of a `completeRequest` call with the same
 * options. For a request whose `split` policy draws the variant, and without `variant`, nothing is drawn: every variant
 * of a weight greater than 0 is resolved, and one that cannot be resolved rejects the call. No parameters are
 * constructed or validated, no provider is created or called and no run record is appended. A request that cannot be
 * resolved rejects with the error `completeRequest` gives for it.
 */
export async function resolveRequestVariantDigests(
  options: Pick<CompleteRequestOptions, 'requestName' | 'requestsDirectory' | 'configurationRoot' | 'variant' | 'settings'>,
): Promise<RequestVariantDigests> {
  const directory = await loadRequestDirectory(await requestsDirectoryOf(options), options.requestName);
  const policy = options.variant === undefined ? (await readVariantsFile(directory))?.policy : undefined;
  if (policy?.type !== 'split') {
    const chosen = await chooseRequestVariant(directory, options.variant);
    return { digest: await digestWithoutParameters(directory, chosen, options.settings) };
  }
  const variants: { name: string; digest: string; weight: number }[] = [];
  for (const [name, weight] of Object.entries(policy.weights)) {
    if (weight === 0) continue;
    const chosen = await chooseRequestVariant(directory, name);
    variants.push({ name, digest: await digestWithoutParameters(directory, chosen, options.settings), weight });
  }
  return { variants };
}

/** The variant inputs of a bundle's loaded assets and its normalized request: the one place that defines them. */
function variantInputs(assets: RequestDirectoryAssets, normalized: NormalizedRequest, limits: AttemptLimits): VariantInputs {
  return {
    promptTemplate: assets.task.value,
    systemPrompt: assets.systemPrompt?.value ?? null,
    outputSchema: assets.outputSchema?.value ?? null,
    // Only for a bundle that has one: a document and a digest without a task schema have no such member.
    ...(assets.taskSchema === undefined ? {} : { taskSchema: assets.taskSchema.value }),
    provider: normalized.provider,
    model: normalized.model,
    thinking: normalized.thinking,
    tools: normalized.toolOptions?.tools ?? [],
    limits: {
      maxFailedAttempts: normalized.maxFailedAttempts,
      maxIterations: normalized.maxIterations,
      maxToolRounds: normalized.toolOptions?.maxRounds ?? null,
      maxToolCalls: normalized.toolOptions?.maxCalls ?? null,
      // Only for a request with a limit: without one the limits, the documents and the digest have no such members.
      ...(hashesAttemptLimits(limits) ? limits : {}),
    },
  };
}

/** What a `completeRequest` call learns about itself that its run record needs. */
interface RequestCallState {
  requestDirectory: string | null;
  variantDigest?: string;
  /** The name of the chosen variant; set only for a bundle with a variants file. */
  variantName?: string;
  /** How that name was chosen; set together with `variantName`. */
  variantSelection?: VariantSelectionKind;
  /** The provider requests handed to the provider, the `attempts` of the record. */
  handedRequests: number;
  /** How many of them rejected. */
  rejectedRequests: number;
  /** Set when the call may make more than one provider request. */
  limited: boolean;
  /** The limit whose use-up ends the call: the provider retries or the correction rounds. */
  exhausted?: 'retries' | 'corrections';
  parameters: ParameterStage;
  /** Whether the content the provider returned satisfies the output schema; null without one. */
  schemaValid: boolean | null;
  /** The data policy of the request; set once it is resolved and valid, so a call that fails before that stores no content. */
  policy?: DataPolicy;
  /** The parameters the call constructed, whole; the policy decides what of them a record holds. */
  constructedParameters?: JsonObject;
  /** The evaluation the call belongs to; set only for the case runs of `llm eval`, never by a library caller. */
  evaluationId?: string;
  /** The evaluated run; set only for the evaluator runs of `llm eval`, never by a library caller. */
  parentRunId?: string;
}

/** The deterministic signals of a call, in recording order: `llm.parameters_valid` when it reached the parameters, then `llm.schema_valid`. */
function callSignals(runId: string, state: RequestCallState): readonly Signal[] {
  return [
    ...(state.parameters === 'none' ? [] : [deterministicSignal(runId, PARAMETERS_VALID_METRIC, state.parameters === 'valid' ? 1 : 0)]),
    ...(state.schemaValid === null ? [] : [deterministicSignal(runId, SCHEMA_VALID_METRIC, state.schemaValid ? 1 : 0)]),
  ];
}

/**
 * Resolve one request bundle and make one raw provider delegation, or, for a request that sets `maxProviderRetries` or
 * `maxCorrectionRounds`, up to 1 plus both: a rejected attempt is made again, and an answer that fails the output
 * schema is sent back for correction. A used-up limit of retries rejects with ATTEMPTS_EXHAUSTED, a used-up limit of
 * corrections with the output code of the last answer. Terminal response envelopes remain
 * owned by `complete`; this boundary returns the provider-neutral raw result
 * (including the provider's `report`) with the run fields of the call and
 * `errors`, which is empty unless the run record or a signal could not be appended. Every
 * call, one that rejects included, appends one run record; a call that fails
 * rejects with its error, which the record does not change. After the record it appends `llm.parameters_valid` for
 * a call that reached its parameters and `llm.schema_valid` for a call whose bundle has an output schema.
 * `options.observer` receives the events of the call; `call-ended` is delivered before this resolves or rejects.
 * A signal aborted before the provider call rejects with CANCELLED and makes no provider call, and an aborted signal
 * stops further attempts.
 */
export async function completeRequest(options: CompleteRequestOptions): Promise<CompleteRequestResult> {
  return completeRequestOf(options);
}

/**
 * One `completeRequest` call of an evaluation: the same call, whose run record, a rejected call's included, also
 * carries `evaluationId`. It is an internal path of `llm eval` and is not exported from the package root, so the
 * library API and `CompleteRequestOptions` are unchanged.
 */
export async function completeEvaluationRequest(options: CompleteRequestOptions, evaluationId: string): Promise<CompleteRequestResult> {
  return completeRequestOf(options, { evaluationId });
}

/**
 * One `completeRequest` call of an evaluator of `llm eval`: the same call, whose run record, a rejected call's included, carries
 * `parentRunId`, the run ID of the case run it evaluates, and no `evaluationId`. An internal path of `llm eval`, not exported
 * from the package root, so the library API and `CompleteRequestOptions` are unchanged.
 */
export async function completeEvaluatorRequest(options: CompleteRequestOptions, parentRunId: string): Promise<CompleteRequestResult> {
  return completeRequestOf(options, { parentRunId });
}

async function completeRequestOf(options: CompleteRequestOptions, identity: { readonly evaluationId?: string; readonly parentRunId?: string } = {}): Promise<CompleteRequestResult> {
  const run = new RunContext();
  const reporter = new CallReporter(options.observer, run.runId, options.operationId);
  // Taken before the first await: a later change of the caller's object has no effect on the call.
  const callerLimit = copyCallerLimit(options.remainingBudget);
  await reporter.started();
  try {
    return await recordedRequest(options, callerLimit, identity, run, reporter);
  } catch (error) {
    await endWithoutRecord(reporter, run, error);
    throw error;
  }
}

/** The call of `completeRequestOf`: its delegation, its run record and `call-ended`. */
async function recordedRequest(options: CompleteRequestOptions, callerLimit: CompleteRequestOptions['remainingBudget'], identity: { readonly evaluationId?: string; readonly parentRunId?: string }, run: RunContext, reporter: CallReporter): Promise<CompleteRequestResult> {
  const state: RequestCallState = {
    requestDirectory: null,
    handedRequests: 0,
    rejectedRequests: 0,
    limited: false,
    parameters: 'none',
    schemaValid: null,
    ...(identity.evaluationId === undefined ? {} : { evaluationId: identity.evaluationId }),
    ...(identity.parentRunId === undefined ? {} : { parentRunId: identity.parentRunId }),
  };
  let result: ProviderCompletionResult;
  try {
    result = await delegate(options, callerLimit, run, state, reporter);
  } catch (error) {
    await recordRejected(error, options, run, state, reporter);
    throw error;
  }
  const fields = run.fields();
  const record = withOperationId(withContent(withVariantChoice(buildRunRecord({
    fields,
    status: 'success',
    errors: [],
    attempts: state.handedRequests,
    failedAttempts: state.rejectedRequests,
    toolRounds: 0,
    toolCalls: result.toolCalls.flat().length,
    trace: run.trace,
    schemaValid: state.schemaValid,
    tags: options.tags,
    ...recordIdentity(options, state),
  }), state), state, { value: result.content }), options.operationId);
  const storeError = await appendRunRecord(record, options.runStore, callSignals(record.runId, state));
  await reporter.ended(record);
  return { ...result, ...fields, errors: storeError === undefined ? [] : [storeError] };
}

type ProviderCompletionResult = Awaited<ReturnType<LlmProvider['complete']>>;

function recordIdentity(options: CompleteRequestOptions, state: RequestCallState) {
  return {
    requestName: options.requestName,
    requestDirectory: state.requestDirectory,
    ...(state.variantDigest === undefined ? {} : { variantDigest: state.variantDigest }),
    ...(state.evaluationId === undefined ? {} : { evaluationId: state.evaluationId }),
    ...(state.parentRunId === undefined ? {} : { parentRunId: state.parentRunId }),
  };
}

/**
 * The record with the name of the chosen variant and how it was chosen beside its digest, as a run-record/v2 document;
 * unchanged, a run-record/v1 document, for a bundle without a variants file and for a call that fails before a variant is chosen.
 */
function withVariantChoice(record: RunRecord, state: RequestCallState): RunRecord {
  if (state.variantName === undefined || state.variantSelection === undefined || record.variant === undefined) return record;
  return { ...record, schema: RUN_RECORD_V2_SCHEMA, variant: { ...record.variant, name: state.variantName, selection: state.variantSelection } };
}

/**
 * The record with the `content` the request's data policy stores, as a run-record/v3 document; unchanged when the policy
 * is unresolved or `none`, or has nothing to store for this call. `output` is absent for a call that did not return.
 */
function withContent(record: RunRecord, state: RequestCallState, output: { readonly value: string | null } | undefined): RunRecord {
  if (state.policy === undefined) return record;
  const content = contentUnderPolicy(state.policy, state.constructedParameters, output);
  return content === undefined ? record : { ...record, schema: RUN_RECORD_V3_SCHEMA, content };
}

/** Append the record of a call that rejects, then deliver `call-ended`. The rejection itself is never changed or hidden by either. */
async function recordRejected(error: unknown, options: CompleteRequestOptions, run: RunContext, state: RequestCallState, reporter: CallReporter): Promise<void> {
  const failure = error instanceof LlmFailure ? error : new LlmFailure('PROVIDER_REQUEST_FAILED', 'provider', 'The request failed.');
  const fields = run.fields();
  // `complete` gives ATTEMPTS_EXHAUSTED the status `provider_error`, and a provider may reject with that code itself,
  // so the status of used-up retries, like `schemaValid` of used-up corrections, comes from the call, not from the code.
  const status = state.exhausted === 'retries' ? 'attempts_exhausted' : failureStatus(failure);
  const schemaValid = state.exhausted === 'corrections' ? false : null;
  // What `call-ended` states when no record can be built.
  let ended: EndedCall = { ...fields, status, errorCodes: [failure.code] };
  try {
    const record = withOperationId(withContent(withVariantChoice(buildRunRecord({
      fields,
      status,
      errors: [{ code: failure.code }],
      attempts: state.handedRequests,
      // Without a limit the one call of a rejected run counts as failed, also when the failure came after its answer.
      failedAttempts: state.limited ? state.rejectedRequests : state.handedRequests,
      toolRounds: 0,
      toolCalls: 0,
      trace: run.trace,
      schemaValid,
      // A call rejected for its tags, or for its operationId beside them, is recorded without tags no record can hold.
      tags: isTags(options.tags) ? options.tags : undefined,
      ...recordIdentity(options, state),
    }), state), state, undefined), options.operationId);
    ended = record;
    await appendRunRecord(record, options.runStore, callSignals(record.runId, { ...state, schemaValid }));
  } catch {
    // A failed record of a failed call is not reported: the call rejects with its own error.
  }
  await reporter.ended(ended);
}

function cancelledFailure(): LlmFailure {
  return new LlmFailure('CANCELLED', 'cancellation', 'The completion was cancelled.');
}

async function delegate(options: CompleteRequestOptions, callerLimit: CompleteRequestOptions['remainingBudget'], run: RunContext, state: RequestCallState, reporter: CallReporter): Promise<ProviderCompletionResult> {
  if (options.operationId !== undefined && !isOperationId(options.operationId)) throw new LlmFailure('REQUEST_INVALID', 'request', 'operationId must be a non-empty string.');
  if (options.tags !== undefined && !isTags(options.tags)) throw new LlmFailure('REQUEST_INVALID', 'request', INVALID_TAGS_MESSAGE);
  const resolved = await loadRequest(options, {
    located: (requestDirectory) => { state.requestDirectory = requestDirectory; },
    parameterStage: (stage) => { state.parameters = stage; },
    // The policy is resolved, and an invalid one rejects the call, before parameters are constructed and before any provider call.
    defaultsLoaded: (defaults) => { state.policy = resolveDataPolicy(options.requestName, defaults?.dataPolicy); },
    parametersConstructed: (parameters) => { state.constructedParameters = parameters; },
  });
  const { loaded, parameters } = resolved;
  if (resolved.variant !== undefined) {
    state.variantName = resolved.variant.name;
    state.variantSelection = resolved.variant.selection;
  }
  const declaredFiles = await materializeParameterFiles(loaded.assets.parametersSchema?.value, parameters);
  try {
    const normalized = await normalizeRequest(bundleRequest(resolved, options.settings), {
      configurationRoot: loaded.requestDirectory,
      literalPromptText: true,
      files: [...declaredFiles.files, ...(options.files ?? [])],
    });
    const limits = attemptLimits(resolved.defaults, { ...(resolved.variant?.settings ?? {}), ...options.settings });
    state.limited = hashesAttemptLimits(limits);
    run.identify(normalized.provider, normalized.model);
    run.trace.inputDigest = inputDigest(parameters, normalized.files);
    state.variantDigest = variantDigest(variantInputs(loaded.assets, normalized, limits));
    // A refused call rejects here, before the provider is validated or called, and is recorded as a rejection.
    const allowance = await checkBudgets({ requestName: options.requestName, runStore: options.runStore, callerLimit, signal: options.signal });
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
      ...(normalized.toolOptions === undefined ? {} : { toolOptions: normalized.toolOptions }),
      ...(normalized.credentials === undefined ? {} : { credentials: normalized.credentials }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...allowance,
    };
    return await attempts(provider, providerRequest, normalized, limits, options.signal, run, state, reporter);
  } finally {
    if (declaredFiles.temporaryRoot !== undefined) {
      await rm(declaredFiles.temporaryRoot, { recursive: true, force: true });
    }
  }
}

/**
 * The provider requests of one call: the first one and, up to the limits, each rejected one again and each answer that
 * fails the output schema sent back. Every request carries what the first one does, the allowance of the one budget
 * check included, and the two counts run over the whole call. Resolves with the last answer.
 */
async function attempts(
  provider: LlmProvider,
  first: ProviderCompletionRequest,
  normalized: NormalizedRequest,
  limits: AttemptLimits,
  signal: AbortSignal | undefined,
  run: RunContext,
  state: RequestCallState,
  reporter: CallReporter,
): Promise<ProviderCompletionResult> {
  let retries = 0;
  let rounds = 0;
  let prompt = first.llmPrompt;
  /** True from the moment a correction prompt is built until it is first handed over. */
  let correctionPending = false;
  for (;;) {
    // Before the first attempt and before every further one.
    if (signal?.aborted) throw cancelledFailure();
    // A request of its own for each attempt, so that none changes what an earlier one was handed.
    const request = { ...first, llmPrompt: prompt };
    let sent: { readonly response: ProviderCompletionResult } | undefined;
    try {
      sent = await reporter.attempt(signal, () => {
        state.handedRequests += 1;
        if (correctionPending) {
          run.trace.correctionRetries += 1;
          correctionPending = false;
        }
        return provider.complete(request);
      });
    } catch (error) {
      state.rejectedRequests += 1;
      run.record(reportOfError(error));
      if (limits.maxProviderRetries === 0) throw error;
      if (retries >= limits.maxProviderRetries) {
        state.exhausted = 'retries';
        throw new LlmFailure('ATTEMPTS_EXHAUSTED', 'retry', 'The provider failure-attempt limit was exhausted.', error);
      }
      retries += 1;
      continue;
    }
    if (sent === undefined) throw cancelledFailure();
    const result = sent.response;
    run.record(result.report);
    run.trace.stopReason = stopReasonOf(result.decision);
    if (normalized.outputSchema === undefined) return result;
    state.schemaValid = outputSatisfiesSchema(result.content, normalized.outputSchema);
    if (state.schemaValid || limits.maxCorrectionRounds === 0 || result.toolCalls.flat().length > 0) return result;
    const answer = result.content ?? '';
    const failure = outputFailure(answer, normalized.outputSchema);
    if (rounds >= limits.maxCorrectionRounds) {
      state.exhausted = 'corrections';
      throw failure;
    }
    rounds += 1;
    prompt = composeCorrectionPrompt(normalized, answer, [boundedMessage(failure.message)]);
    correctionPending = true;
  }
}
