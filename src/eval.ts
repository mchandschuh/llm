import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ajv2020, type ErrorObject } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { boundedMessage, LlmFailure } from './errors.js';
import { loadRequestDirectory, locateRequest } from './request-directory.js';
import { chooseRequestVariant, readVariantsFile } from './request-variants.js';
import { completeEvaluationRequest, completeEvaluatorRequest } from './request.js';
import { resolveRequestDirectories } from './requests-config.js';
import { resolveRunStore, type RunStore } from './run-store.js';
import { parseSchema, evalCaseProblems, type LoadedSchema } from './schema.js';
import { recordSignal } from './signal.js';
import type { JsonObject, LlmError } from './types.js';

/** @see schemas/eval-case/v1/eval-case.schema.json */
export const EVAL_CASE_SCHEMA = 'https://schemas.handschuh.dev/llm/eval-case/v1' as const;

/** @see schemas/eval-case/v2/eval-case.schema.json */
export const EVAL_CASE_V2_SCHEMA = 'https://schemas.handschuh.dev/llm/eval-case/v2' as const;

/** The metric `llm eval` records on each case run that returns and has a deterministic grader: 1 when the grader passed, 0 otherwise. */
export const EVAL_PASS_METRIC = 'eval.pass';

/** The metric `llm eval` records on a case run whose evaluator returned a numeric score: the score, with source `evaluator`. */
export const EVAL_SCORE_METRIC = 'eval.score';

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const evalCaseV2Validator = addFormats(new Ajv2020({ allErrors: true, strict: false })).compile(
  JSON.parse(await readFile(fileURLToPath(new URL('../schemas/eval-case/v2/eval-case.schema.json', import.meta.url)), 'utf8')) as Record<string, unknown>,
);

/** The reasons `value` is not an eval-case/v2 document, or an empty list when it is one. */
function evalCaseV2Problems(value: unknown): string[] {
  if (evalCaseV2Validator(value)) return [];
  return (evalCaseV2Validator.errors ?? []).map((error: ErrorObject) => `${error.instancePath || '/'} ${error.message}`);
}

function namesEvalCaseV2(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && (value as { schema?: unknown }).schema === EVAL_CASE_V2_SCHEMA;
}

/** The row label of a bundle without a variants file. */
export const DEFAULT_VARIANT_LABEL = 'default';

export type EvalGrader =
  | { readonly type: 'equals'; readonly expected: unknown }
  | { readonly type: 'subset'; readonly expected: unknown }
  | { readonly type: 'schema'; readonly schema: JsonObject }
  | { readonly type: 'evaluator'; readonly request: string; readonly parameters: Readonly<Record<string, EvaluatorMapping>> };

/** Where one parameter of an evaluator request takes its value from. */
export type EvaluatorMapping =
  | { readonly from: 'case'; readonly parameter: string }
  | { readonly from: 'output' };

/** One evaluation case of a request bundle. */
export interface EvalCase {
  /** The file name without `.json`. */
  readonly id: string;
  readonly parameters: JsonObject;
  readonly grader: EvalGrader;
}

/** A case as loaded: the file it was read from, as harness errors name it, and the compiled schema of a `schema` grader. */
interface LoadedCase extends EvalCase {
  readonly file: string;
  readonly compiled?: LoadedSchema;
}

function harnessError(message: string): LlmFailure {
  return new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(message));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** JSON equality of two parsed values: objects ignore member order, arrays keep it. */
export function jsonEquals(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((item, index) => jsonEquals(actual[index], item));
  }
  if (isRecord(expected)) {
    if (!isRecord(actual)) return false;
    const names = Object.keys(expected);
    return Object.keys(actual).length === names.length && names.every((name) => Object.hasOwn(actual, name) && jsonEquals(actual[name], expected[name]));
  }
  return !Array.isArray(actual) && !isRecord(actual) && actual === expected;
}

/** JSON subset match: an object `expected` is held member by member, any other value is compared as `jsonEquals` does. */
export function jsonSubset(actual: unknown, expected: unknown): boolean {
  if (!isRecord(expected)) return jsonEquals(actual, expected);
  if (!isRecord(actual)) return false;
  return Object.keys(expected).every((name) => Object.hasOwn(actual, name) && jsonSubset(actual[name], expected[name]));
}

/**
 * The grade of one case run: 1 when the grader passes on the content the run returned, 0 otherwise, also for content that is null or
 * not JSON. An evaluator grader has no pass: its case is graded by the evaluator's score, so it counts as 0.
 */
export function gradeContent(grader: EvalGrader, content: string | null, compiled?: LoadedSchema): 0 | 1 {
  if (content === null || grader.type === 'evaluator') return 0;
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return 0;
  }
  if (grader.type === 'equals') return jsonEquals(value, grader.expected) ? 1 : 0;
  if (grader.type === 'subset') return jsonSubset(value, grader.expected) ? 1 : 0;
  const loaded = compiled ?? parseSchema(grader.schema);
  return loaded.validator(value) === true ? 1 : 0;
}

/**
 * Read the cases of one request bundle: every `*.json` file directly in `<request-name>.eval/`, in ascending
 * case-ID order. Every file is validated against the eval-case version its `schema` member names (v2, otherwise
 * v1) and every `schema` grader is compiled, before any run; the first file that fails is a harness error that names it.
 */
async function loadEvalCases(requestDirectory: string, requestName: string): Promise<readonly LoadedCase[]> {
  const directory = resolve(requestDirectory, `${requestName}.eval`);
  let names: string[];
  try {
    const info = await lstat(directory);
    if (!info.isDirectory()) throw new Error('not a directory');
    names = await readdir(directory);
  } catch {
    throw harnessError(`Request '${requestName}' has no evaluation cases: the directory ${requestName}.eval does not exist in its bundle.`);
  }
  const files = names.filter((name) => name.endsWith('.json') && name.length > '.json'.length).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  if (files.length === 0) throw harnessError(`Request '${requestName}' has no evaluation cases: ${requestName}.eval holds no <case-id>.json file.`);
  const cases: LoadedCase[] = [];
  for (const file of files) {
    const path = resolve(directory, file);
    const where = `${requestName}.eval/${file}`;
    let value: unknown;
    try {
      const info = await lstat(path);
      if (!info.isFile()) throw new Error('not a regular file');
      value = JSON.parse(await readFile(path, 'utf8'));
    } catch {
      throw harnessError(`Evaluation case ${where} could not be read as a JSON file.`);
    }
    const version = namesEvalCaseV2(value) ? 'v2' : 'v1';
    const problems = version === 'v2' ? evalCaseV2Problems(value) : evalCaseProblems(value);
    if (problems.length > 0) throw harnessError(`Evaluation case ${where} does not satisfy eval-case/${version}: ${problems.join('; ')}.`);
    const found = value as { readonly parameters: JsonObject; readonly grader: EvalGrader };
    let compiled: LoadedSchema | undefined;
    if (found.grader.type === 'schema') {
      try {
        compiled = parseSchema(found.grader.schema);
      } catch {
        throw harnessError(`Evaluation case ${where} has a schema grader whose schema cannot be compiled.`);
      }
    }
    cases.push({ id: file.slice(0, -'.json'.length), file: where, parameters: found.parameters, grader: found.grader, ...(compiled === undefined ? {} : { compiled }) });
  }
  return cases;
}

export interface EvaluationOptions {
  readonly requestName: string;
  /** The `--variant` names in the order given; the variants file's default (or the bundle as it is) when empty. */
  readonly variants?: readonly string[];
  /** The `--case` names; every case of the request when empty. */
  readonly cases?: readonly string[];
  readonly requestsDirectory?: string;
  readonly configurationRoot?: string;
  /** The store of the run records and signals; the configured store without it. */
  readonly runStore?: RunStore;
}

/** The totals of the case runs of one variant. */
export interface EvaluationRow {
  readonly variant: string;
  readonly cases: number;
  readonly passed: number;
  /** The sum of the input and output tokens of the runs that returned. */
  readonly tokens: number;
  /** The sum of the reported costs of the runs that returned; null when none reported one. */
  readonly cost: number | null;
  /** The mean duration in milliseconds of the runs that returned, rounded; null when none returned. */
  readonly latencyMs: number | null;
}

export interface EvaluationResult {
  readonly evaluationId: string;
  readonly rows: readonly EvaluationRow[];
}

function storeFailure(error: LlmError): LlmFailure {
  return new LlmFailure(error.code, error.phase, boundedMessage(error.message));
}

/** Names in the order given, each once. */
function distinct(names: readonly string[]): string[] {
  return [...new Set(names)];
}

/** Whether `schema` is an output schema that yields a numeric score: an object schema whose `required` lists `score` and whose `properties.score` is a number or an integer, and whose `properties.rationale`, when declared, is a string. */
export function yieldsScore(schema: unknown): boolean {
  if (!isRecord(schema) || schema.type !== 'object' || !Array.isArray(schema.required) || !schema.required.includes('score')) return false;
  const properties = schema.properties;
  if (!isRecord(properties) || !isRecord(properties.score) || (properties.score.type !== 'number' && properties.score.type !== 'integer')) return false;
  return !Object.hasOwn(properties, 'rationale') || (isRecord(properties.rationale) && properties.rationale.type === 'string');
}

/** Where an evaluator request runs: the configured directory that holds it, and its default variant when it has a variants file. */
interface EvaluatorTarget {
  readonly directory: string;
  readonly variant?: string;
}

/**
 * Check the evaluator of every case whose grader is an evaluator grader, before any provider call or run record: the request must be
 * held by a configured request directory, located as `completeRequest` locates it, and the output schema it runs with (its own, or the
 * one of its default variant), as loaded before parameter substitution, must yield a numeric score. Returns the directory of each
 * evaluator request by name; a failure is a harness error that names the case file and the evaluator request.
 */
async function checkEvaluators(cases: readonly LoadedCase[], options: EvaluationOptions): Promise<ReadonlyMap<string, EvaluatorTarget>> {
  const evaluators = new Map<string, EvaluatorTarget>();
  let configured: readonly string[] | undefined;
  for (const evalCase of cases) {
    const grader = evalCase.grader;
    if (grader.type !== 'evaluator') continue;
    const named = `Evaluation case ${evalCase.file} names the evaluator request '${grader.request}'`;
    let outputSchema: unknown;
    try {
      configured ??= options.requestsDirectory === undefined
        ? await resolveRequestDirectories({ applicationSourceDirectory: options.configurationRoot })
        : [options.requestsDirectory];
      const directory = await locateRequest(configured, grader.request);
      const bundle = await loadRequestDirectory(directory, grader.request);
      // The evaluator runs with its default variant, named, so that a `split` or `fixed` policy never runs another one than is checked.
      const variant = (await readVariantsFile(bundle))?.default;
      const chosen = await chooseRequestVariant(bundle, variant);
      outputSchema = (chosen?.assets ?? bundle.assets).outputSchema?.value;
      evaluators.set(grader.request, { directory, ...(variant === undefined ? {} : { variant }) });
    } catch (error) {
      throw harnessError(`${named}, which cannot be loaded from the configured request directories: ${error instanceof Error ? error.message : 'it could not be read'}`);
    }
    if (outputSchema === undefined) throw harnessError(`${named}, which has no output schema; an evaluator's output schema must declare a required numeric score.`);
    if (!yieldsScore(outputSchema)) throw harnessError(`${named}, whose output schema does not yield a numeric score: it must be an object schema that lists score in required, declares score as a number or integer and, when it declares rationale, as a string.`);
  }
  return evaluators;
}

/**
 * Run the evaluator of one evaluated case run: one `completeRequest` call of the evaluator request, recorded as a child of the
 * evaluated run, and the score it returns as the `eval.score` signal of the evaluated run. A call that rejects, or content that is
 * not a JSON object with a numeric `score`, records no signal and is no harness error.
 */
async function runEvaluator(
  evalCase: LoadedCase,
  grader: Extract<EvalGrader, { readonly type: 'evaluator' }>,
  evaluated: { readonly runId: string; readonly content: string },
  target: EvaluatorTarget,
  runStore: RunStore,
): Promise<void> {
  const parameters: Record<string, unknown> = {};
  for (const [name, mapping] of Object.entries(grader.parameters)) {
    if (mapping.from === 'output') parameters[name] = evaluated.content;
    else if (Object.hasOwn(evalCase.parameters, mapping.parameter)) parameters[name] = evalCase.parameters[mapping.parameter];
  }
  let judged;
  try {
    judged = await completeEvaluatorRequest({
      requestName: grader.request,
      requestsDirectory: target.directory,
      parameters: parameters as JsonObject,
      ...(target.variant === undefined ? {} : { variant: target.variant }),
      runStore,
    }, evaluated.runId);
  } catch {
    return;
  }
  if (judged.errors.length > 0) throw storeFailure(judged.errors[0]!);
  let score: unknown;
  try {
    score = (JSON.parse(judged.content ?? '') as { readonly score?: unknown } | null)?.score;
  } catch {
    return;
  }
  if (typeof score !== 'number' || !Number.isFinite(score)) return;
  try {
    await recordSignal({ runId: evaluated.runId, metric: EVAL_SCORE_METRIC, value: score, source: 'evaluator', sourceId: judged.runId }, { runStore });
  } catch (error) {
    throw error instanceof LlmFailure ? error : harnessError('The eval.score signal could not be recorded.');
  }
}

/**
 * Run the evaluation of one request: every chosen case against every chosen variant, one `completeRequest` call
 * after another, variant by variant, each recorded with the evaluation ID, and one `eval.pass` signal on each run
 * that returns whose case has a deterministic grader. A case with an evaluator grader instead gets, after its run, one recorded
 * evaluator run (a child of the case run) and, for a numeric score, the `eval.score` signal; it counts as not passed. A call
 * that rejects counts as not passed. A harness error rejects with an LlmFailure: everything
 * that can be found without a provider call is found before the first call, and a run record or signal that
 * cannot be written stops the evaluation at that case.
 */
export async function runEvaluation(options: EvaluationOptions): Promise<EvaluationResult> {
  const { requestName } = options;
  const requestsDirectory = options.requestsDirectory
    ?? await locateRequest(await resolveRequestDirectories({ applicationSourceDirectory: options.configurationRoot }), requestName);
  const bundle = await loadRequestDirectory(requestsDirectory, requestName);
  const cases = await loadEvalCases(bundle.requestDirectory, requestName);

  const chosenCases = distinct(options.cases ?? []);
  for (const name of chosenCases) {
    if (!cases.some((entry) => entry.id === name)) throw harnessError(`Request '${requestName}' has no evaluation case '${name}'. Cases: ${cases.map((entry) => entry.id).join(', ')}.`);
  }
  const selectedCases = chosenCases.length === 0 ? cases : cases.filter((entry) => chosenCases.includes(entry.id));
  const evaluators = await checkEvaluators(cases, options);

  // Without `--variant` the variants file's default is passed by name, so that an explicit choice wins over a `split` policy
  // (WI-0039_REQ_002) and the evaluation never draws a variant at random; a bundle without a variants file runs as it is,
  // labelled `default`.
  const requested = distinct(options.variants ?? []);
  const defaultName = requested.length === 0 ? (await readVariantsFile(bundle))?.default : undefined;
  const variants: { readonly name: string | undefined; readonly label: string }[] = [];
  for (const name of requested.length === 0 ? [defaultName] : requested) {
    const chosen = await chooseRequestVariant(bundle, name);
    variants.push({ name: chosen?.name, label: chosen?.name ?? DEFAULT_VARIANT_LABEL });
  }

  const runStore = options.runStore ?? await resolveRunStore();
  const evaluationId = randomUUID();
  const rows: EvaluationRow[] = [];
  for (const variant of variants) {
    let passed = 0;
    let tokens = 0;
    let cost: number | null = null;
    let durationMs = 0;
    let returned = 0;
    for (const evalCase of selectedCases) {
      let result;
      try {
        result = await completeEvaluationRequest({
          requestName,
          requestsDirectory,
          parameters: evalCase.parameters,
          ...(variant.name === undefined ? {} : { variant: variant.name }),
          runStore,
        }, evaluationId);
      } catch {
        continue;
      }
      if (result.errors.length > 0) throw storeFailure(result.errors[0]!);
      const grade = gradeContent(evalCase.grader, result.content, evalCase.compiled);
      if (evalCase.grader.type === 'evaluator') {
        if (result.content !== null) await runEvaluator(evalCase, evalCase.grader, { runId: result.runId, content: result.content }, evaluators.get(evalCase.grader.request)!, runStore);
      } else {
        try {
          await recordSignal({ runId: result.runId, metric: EVAL_PASS_METRIC, value: grade, source: 'deterministic' }, { runStore });
        } catch (error) {
          throw error instanceof LlmFailure ? error : harnessError('The eval.pass signal could not be recorded.');
        }
      }
      returned += 1;
      passed += grade;
      tokens += (result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0);
      if (result.cost.source === 'reported') cost = (cost ?? 0) + result.cost.amount;
      durationMs += result.durationMs;
    }
    rows.push({
      variant: variant.label,
      cases: selectedCases.length,
      passed,
      tokens,
      cost,
      latencyMs: returned === 0 ? null : Math.round(durationMs / returned),
    });
  }
  return { evaluationId, rows };
}
