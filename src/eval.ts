import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { boundedMessage, LlmFailure } from './errors.js';
import { loadRequestDirectory, locateRequest } from './request-directory.js';
import { chooseRequestVariant, readVariantsFile } from './request-variants.js';
import { completeEvaluationRequest } from './request.js';
import { resolveRequestDirectories } from './requests-config.js';
import { resolveRunStore, type RunStore } from './run-store.js';
import { parseSchema, evalCaseProblems, type LoadedSchema } from './schema.js';
import { recordSignal } from './signal.js';
import type { JsonObject, LlmError } from './types.js';

/** @see schemas/eval-case/v1/eval-case.schema.json */
export const EVAL_CASE_SCHEMA = 'https://schemas.handschuh.dev/llm/eval-case/v1' as const;

/** The metric `llm eval` records on each case run that returns: 1 when the grader passed, 0 otherwise. */
export const EVAL_PASS_METRIC = 'eval.pass';

/** The row label of a bundle without a variants file. */
export const DEFAULT_VARIANT_LABEL = 'default';

export type EvalGrader =
  | { readonly type: 'equals'; readonly expected: unknown }
  | { readonly type: 'subset'; readonly expected: unknown }
  | { readonly type: 'schema'; readonly schema: JsonObject };

/** One evaluation case of a request bundle. */
export interface EvalCase {
  /** The file name without `.json`. */
  readonly id: string;
  readonly parameters: JsonObject;
  readonly grader: EvalGrader;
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

/** The grade of one case run: 1 when the grader passes on the content the run returned, 0 otherwise, also for content that is null or not JSON. */
export function gradeContent(grader: EvalGrader, content: string | null, compiled?: LoadedSchema): 0 | 1 {
  if (content === null) return 0;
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
 * case-ID order. Every file is validated against eval-case/v1 and every `schema` grader is compiled, before any
 * run; the first file that fails is a harness error that names it.
 */
async function loadEvalCases(requestDirectory: string, requestName: string): Promise<readonly (EvalCase & { readonly compiled?: LoadedSchema })[]> {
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
  const cases: (EvalCase & { readonly compiled?: LoadedSchema })[] = [];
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
    const problems = evalCaseProblems(value);
    if (problems.length > 0) throw harnessError(`Evaluation case ${where} does not satisfy eval-case/v1: ${problems.join('; ')}.`);
    const found = value as { readonly parameters: JsonObject; readonly grader: EvalGrader };
    let compiled: LoadedSchema | undefined;
    if (found.grader.type === 'schema') {
      try {
        compiled = parseSchema(found.grader.schema);
      } catch {
        throw harnessError(`Evaluation case ${where} has a schema grader whose schema cannot be compiled.`);
      }
    }
    cases.push({ id: file.slice(0, -'.json'.length), parameters: found.parameters, grader: found.grader, ...(compiled === undefined ? {} : { compiled }) });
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

/**
 * Run the evaluation of one request: every chosen case against every chosen variant, one `completeRequest` call
 * after another, variant by variant, each recorded with the evaluation ID, and one `eval.pass` signal on each run
 * that returns. A call that rejects counts as not passed. A harness error rejects with an LlmFailure: everything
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

  const runStore = options.runStore ?? resolveRunStore();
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
      try {
        await recordSignal({ runId: result.runId, metric: EVAL_PASS_METRIC, value: grade, source: 'deterministic' }, { runStore });
      } catch (error) {
        throw error instanceof LlmFailure ? error : harnessError('The eval.pass signal could not be recorded.');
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
