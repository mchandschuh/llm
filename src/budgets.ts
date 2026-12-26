import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { boundedMessage, LlmFailure } from './errors.js';
import { resolveRunStore, UNRESOLVED_RUN_STORE, type RunStore } from './run-store.js';
import type { ProviderCompletionRequest } from './types.js';

const CONFIG_FILE = 'config.json';
const ENVIRONMENT_ROOT = 'LLM_CONFIG';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MIN_TIME_MS = -8.64e15;
const PERIOD_PATTERN = /^([1-9][0-9]*)([hd])$/u;
const BUDGET_MEMBERS = new Set(['request', 'period', 'maxRuns', 'maxTokens', 'maxCostUsd', 'maxCallCostUsd']);

/** One budget of the `budgets` member of `config.json`, validated. */
export interface Budget {
  /** The member name of the budget in `budgets`. */
  readonly name: string;
  /** The request name the budget is for; absent for a global budget. */
  readonly request?: string;
  /** The period as written (`1h`, `1d`, `30d`) and in milliseconds. */
  readonly period?: { readonly text: string; readonly milliseconds: number };
  readonly maxRuns?: number;
  readonly maxTokens?: number;
  readonly maxCostUsd?: number;
  readonly maxCallCostUsd?: number;
}

export interface BudgetResolutionOptions {
  readonly workingDirectory?: string;
  readonly homeDirectory?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}

export interface BudgetCheckOptions extends BudgetResolutionOptions {
  /** The request name of a `completeRequest` call; absent for `complete` and chat turns. */
  readonly requestName?: string;
  /** The store the call appends its record to; the configured store when absent. */
  readonly runStore?: RunStore;
  /** The time the run starts; the current time when absent. */
  readonly now?: Date;
  /** The caller's remaining limit for this call: the `remainingBudget` option of `complete` and `completeRequest`. */
  readonly callerLimit?: RemainingBudget;
  /** The `signal` of the call: aborting it ends the wait for the run store. */
  readonly signal?: AbortSignal;
}

/** What a call may still spend: the `remainingBudget` of a provider request, and the form of a caller's limit. */
type RemainingBudget = NonNullable<ProviderCompletionRequest['remainingBudget']>;

/** What a run that no budget refuses learns from its budgets. */
export interface BudgetAllowance {
  /** The smallest `maxCallCostUsd` of the budgets that apply to the run; absent when none sets one. */
  readonly maxCallCostUsd?: number;
  /**
   * The smallest, for each of `tokens` and `costUsd`, of what is left of the budgets with `maxTokens` or `maxCostUsd`
   * that apply to the run and of the caller's limit, with the caller's `deadline`. A run that made no provider call
   * counts as zero cost. What is left of the cost budgets is not known when a run counted toward one made a provider
   * call and has no reported USD cost: `costUsd` is then the caller's, and absent without one. The member is absent
   * when no such budget applies and the caller gives no limit.
   */
  readonly remainingBudget?: RemainingBudget;
}

function invalid(message: string): LlmFailure {
  return new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(message));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function configurationRoots(workingDirectory: string, homeDirectory: string, environment: Readonly<Record<string, string | undefined>>): string[] {
  const roots = [resolve(workingDirectory, '.config'), resolve(homeDirectory, '.llm')];
  const environmentRoot = environment[ENVIRONMENT_ROOT];
  if (environmentRoot !== undefined) {
    if (!isAbsolute(environmentRoot)) throw invalid(`The budgets cannot be read: ${ENVIRONMENT_ROOT} must be an absolute directory.`);
    const resolvedRoot = resolve(environmentRoot);
    if (!existsSync(resolvedRoot) || !lstatSync(resolvedRoot).isDirectory() || lstatSync(resolvedRoot).isSymbolicLink()) {
      throw invalid(`The budgets cannot be read: ${ENVIRONMENT_ROOT} must point to an existing real directory.`);
    }
    roots.push(resolvedRoot);
  }
  return roots;
}

/** The `budgets` member of one layer, or undefined when the layer has no config.json or no such member. */
function readLayer(directory: string): Record<string, unknown> | undefined {
  const path = join(directory, CONFIG_FILE);
  if (!existsSync(path)) return undefined;
  let value: unknown;
  try {
    if (!statSync(path).isFile()) throw new Error('not a file');
    value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    throw invalid(`The budgets cannot be known because the configuration file could not be read: ${path}.`);
  }
  if (!isObject(value)) throw invalid(`The budgets cannot be known because the configuration file does not contain an object: ${path}.`);
  if (value.budgets === undefined) return undefined;
  if (!isObject(value.budgets)) throw invalid(`budgets must be an object whose members are budgets: ${path}.`);
  return value.budgets;
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validateBudget(name: string, value: Record<string, unknown>): Budget {
  const where = `budgets.${name}`;
  for (const member of Object.keys(value)) {
    if (!BUDGET_MEMBERS.has(member)) throw invalid(`${where}.${member} is not a budget member; the members are ${[...BUDGET_MEMBERS].join(', ')}.`);
  }
  const { request, period, maxRuns, maxTokens, maxCostUsd, maxCallCostUsd } = value;
  if (request !== undefined && (typeof request !== 'string' || request === '')) throw invalid(`${where}.request must be a non-empty request name.`);
  let parsedPeriod: Budget['period'];
  if (period !== undefined) {
    const match = typeof period === 'string' ? PERIOD_PATTERN.exec(period) : null;
    if (match === null) throw invalid(`${where}.period must be a positive integer followed by h or d, such as 1h, 1d or 30d.`);
    const milliseconds = Number(match[1]) * (match[2] === 'h' ? HOUR_MS : DAY_MS);
    if (!Number.isSafeInteger(milliseconds)) throw invalid(`${where}.period is too long.`);
    parsedPeriod = { text: period as string, milliseconds };
  }
  if (maxRuns !== undefined && !nonNegativeInteger(maxRuns)) throw invalid(`${where}.maxRuns must be a non-negative integer.`);
  if (maxTokens !== undefined && !nonNegativeInteger(maxTokens)) throw invalid(`${where}.maxTokens must be a non-negative integer.`);
  if (maxCostUsd !== undefined && !(typeof maxCostUsd === 'number' && Number.isFinite(maxCostUsd) && maxCostUsd >= 0)) throw invalid(`${where}.maxCostUsd must be a non-negative number.`);
  if (maxCallCostUsd !== undefined && !(typeof maxCallCostUsd === 'number' && Number.isFinite(maxCallCostUsd) && maxCallCostUsd > 0)) throw invalid(`${where}.maxCallCostUsd must be a positive number.`);
  if (maxRuns === undefined && maxTokens === undefined && maxCostUsd === undefined && maxCallCostUsd === undefined) {
    throw invalid(`${where} must set at least one of maxRuns, maxTokens, maxCostUsd and maxCallCostUsd.`);
  }
  if ((maxRuns !== undefined || maxTokens !== undefined || maxCostUsd !== undefined) && parsedPeriod === undefined) {
    throw invalid(`${where}.period is required when maxRuns, maxTokens or maxCostUsd is set.`);
  }
  return {
    name,
    ...(request === undefined ? {} : { request: request as string }),
    ...(parsedPeriod === undefined ? {} : { period: parsedPeriod }),
    ...(maxRuns === undefined ? {} : { maxRuns: maxRuns as number }),
    ...(maxTokens === undefined ? {} : { maxTokens: maxTokens as number }),
    ...(maxCostUsd === undefined ? {} : { maxCostUsd: maxCostUsd as number }),
    ...(maxCallCostUsd === undefined ? {} : { maxCallCostUsd: maxCallCostUsd as number }),
  };
}

/**
 * The budgets of the layered configuration: the member `budgets` of `config.json` in
 * `<working directory>/.config`, then `<home>/.llm`, then the directory `LLM_CONFIG` names, merged member by
 * member (a budget, and each member of a budget) with each later layer winning. A configuration that cannot be
 * read, or a budget that breaks the rule, throws CONFIGURATION_INVALID: the budgets cannot be known.
 */
export function resolveBudgets(options: BudgetResolutionOptions = {}): readonly Budget[] {
  const workingDirectory = resolve(options.workingDirectory ?? process.cwd());
  const homeDirectory = resolve(options.homeDirectory ?? homedir());
  const environment = options.environment ?? process.env;
  const merged = new Map<string, Record<string, unknown>>();
  for (const root of configurationRoots(workingDirectory, homeDirectory, environment)) {
    const layer = readLayer(root);
    if (layer === undefined) continue;
    for (const [name, value] of Object.entries(layer)) {
      if (!isObject(value)) throw invalid(`budgets.${name} must be an object.`);
      merged.set(name, { ...(merged.get(name) ?? {}), ...value });
    }
  }
  return [...merged].map(([name, value]) => validateBudget(name, value));
}

interface Spend {
  runs: number;
  tokens: number;
  cost: number;
  /** The part of `cost` that runs without a provider call report: `maxCostUsd` counts it, `remainingBudget` does not. */
  unsentCost: number;
  /** Whether a run that made a provider call and is counted toward `cost` has no reported USD cost, so what was spent is not known. */
  costUnknown: boolean;
}

function tokensOf(usage: Record<string, unknown> | undefined): number {
  let total = 0;
  for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    const value = usage?.[key];
    if (typeof value === 'number') total += value;
  }
  return total;
}

function appliesTo(budget: Budget, requestName: string | undefined): boolean {
  return budget.request === undefined || (requestName !== undefined && budget.request === requestName);
}

function hasSpendLimit(budget: Budget): boolean {
  return budget.maxRuns !== undefined || budget.maxTokens !== undefined || budget.maxCostUsd !== undefined;
}

function reached(budget: Budget, spend: Spend): { readonly limit: string; readonly value: number; readonly spent: string } | undefined {
  if (budget.maxRuns !== undefined && spend.runs >= budget.maxRuns) return { limit: 'maxRuns', value: budget.maxRuns, spent: `${spend.runs} runs` };
  if (budget.maxTokens !== undefined && spend.tokens >= budget.maxTokens) return { limit: 'maxTokens', value: budget.maxTokens, spent: `${spend.tokens} tokens` };
  if (budget.maxCostUsd !== undefined && spend.cost >= budget.maxCostUsd) return { limit: 'maxCostUsd', value: budget.maxCostUsd, spent: `${spend.cost} USD` };
  return undefined;
}

/**
 * The result of the read `start` begins, or a CANCELLED failure as soon as `signal` aborts, without waiting for the
 * read; no read is started for a signal that is already aborted.
 */
function untilAborted<T>(signal: AbortSignal | undefined, start: () => Promise<T>): Promise<T> {
  if (signal === undefined) return start();
  const cancelled = (): LlmFailure => new LlmFailure('CANCELLED', 'cancellation', 'The completion was cancelled.');
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<T>((resolvePromise, reject) => {
    const abort = (): void => reject(cancelled());
    signal.addEventListener('abort', abort, { once: true });
    // A rejection of an abandoned read is handled here too.
    void start().then(resolvePromise, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function spendOf(budgets: readonly Budget[], runStore: RunStore | undefined, now: Date, signal: AbortSignal | undefined): Promise<Map<Budget, Spend>> {
  let store: RunStore;
  try {
    store = runStore ?? await resolveRunStore();
  } catch (error) {
    // The message of the run store failure that `appendRunRecord` reports, so a response carries it once.
    throw invalid(`${UNRESOLVED_RUN_STORE}${error instanceof Error ? error.message : 'unknown error'}`);
  }
  const nowMs = now.getTime();
  const windows = new Map(budgets.map((budget) => [budget, new Date(Math.max(nowMs - budget.period!.milliseconds, MIN_TIME_MS)).getTime()] as const));
  const from = new Date(Math.min(...windows.values()));
  const spend = new Map<Budget, Spend>(budgets.map((budget) => [budget, { runs: 0, tokens: 0, cost: 0, unsentCost: 0, costUnknown: false }]));
  try {
    for await (const entry of store.iterate({ from, to: now })) {
      // An aborted call has stopped waiting; leave the store's read at its next entry.
      if (signal?.aborted) break;
      if (!('record' in entry)) continue;
      const { record } = entry;
      // A refused run is not spend: it started no provider call.
      if (record.status === 'budget_exceeded') continue;
      const startedAt = Date.parse(record.startedAt);
      for (const budget of budgets) {
        if (budget.request !== undefined && record.requestName !== budget.request) continue;
        if (startedAt < windows.get(budget)! || startedAt > nowMs) continue;
        const total = spend.get(budget)!;
        total.runs += 1;
        // Its tokens and cost are those of its child runs, which are counted on their own.
        if (record.aggregatesChildRuns === true) continue;
        total.tokens += tokensOf(record.usage as Record<string, unknown> | undefined);
        // `attempts` 0 is a run that handed nothing to the provider, whatever its status.
        const unsent = record.attempts === 0;
        if (record.cost.source === 'reported' && record.cost.currency === 'USD') {
          total.cost += record.cost.amount;
          if (unsent) total.unsentCost += record.cost.amount;
        } else if (!unsent) total.costUnknown = true;
      }
    }
  } catch (error) {
    throw new LlmFailure('SOURCE_RESOLUTION_FAILED', 'source-resolution', boundedMessage(`The run store could not be read, so the budgets cannot be checked: ${error instanceof Error ? error.message : 'unknown error'}`));
  }
  // Sums of decimal costs carry binary rounding error; compare them at 12 decimals.
  for (const total of spend.values()) total.cost = Number(total.cost.toFixed(12));
  return spend;
}

/** What is left of the token and cost limits of `budgets`, the smallest of each; undefined when none has either limit. */
function remainingOf(budgets: readonly Budget[], spend: ReadonlyMap<Budget, Spend>): BudgetAllowance['remainingBudget'] {
  const tokenLimited = budgets.filter((budget) => budget.maxTokens !== undefined);
  const costLimited = budgets.filter((budget) => budget.maxCostUsd !== undefined);
  if (tokenLimited.length === 0 && costLimited.length === 0) return undefined;
  const costKnown = costLimited.length > 0 && costLimited.every((budget) => !spend.get(budget)!.costUnknown);
  return {
    ...(tokenLimited.length === 0 ? {} : { tokens: Math.min(...tokenLimited.map((budget) => budget.maxTokens! - spend.get(budget)!.tokens)) }),
    ...(costKnown ? { costUsd: Number(Math.min(...costLimited.map((budget) => budget.maxCostUsd! - (spend.get(budget)!.cost - spend.get(budget)!.unsentCost))).toFixed(12)) } : {}),
  };
}

/**
 * Refuse a caller limit that a call cannot run under: REQUEST_INVALID for a limit that is not an object, a `tokens` or
 * `costUsd` that is not a finite number or a `deadline` that is not a valid Date, and BUDGET_EXCEEDED for a limit that is used up at `now`.
 */
function checkCallerLimit(limit: RemainingBudget, now: Date): void {
  const notValid = (message: string): LlmFailure => new LlmFailure('REQUEST_INVALID', 'request', message);
  if (!isObject(limit)) throw notValid('remainingBudget must be an object.');
  const { tokens, costUsd, deadline } = limit;
  const amounts = Object.entries({ tokens, costUsd }).filter((entry): entry is [string, number] => entry[1] !== undefined);
  for (const [member, value] of amounts) {
    if (!Number.isFinite(value)) throw notValid(`remainingBudget.${member} must be a finite number.`);
  }
  if (deadline !== undefined && !(deadline instanceof Date && !Number.isNaN(deadline.getTime()))) throw notValid('remainingBudget.deadline must be a valid Date.');
  const usedUp = (member: string): LlmFailure => new LlmFailure('BUDGET_EXCEEDED', 'budget', boundedMessage(`The caller's limit is used up and refuses the run: remainingBudget.${member}.`));
  for (const [member, value] of amounts) {
    if (value <= 0) throw usedUp(`${member} is ${value}`);
  }
  if (deadline !== undefined && deadline.getTime() <= now.getTime()) throw usedUp(`deadline ${deadline.toISOString()} is not after the current time`);
}

/**
 * A copy of a caller's limit, its `deadline` included, taken when a call is made, so that what the caller changes
 * afterwards has no effect on the call. It refuses nothing: a value that is not an object is returned unchanged, and
 * `checkBudgets` refuses the copy as it would the limit. The members are read by name, so one that a getter offers is
 * copied, and a member that cannot be read fails again with its error when the copy is checked.
 */
export function copyCallerLimit(limit: RemainingBudget | undefined): RemainingBudget | undefined {
  if (!isObject(limit)) return limit;
  try {
    const { tokens, costUsd, deadline } = limit;
    return { tokens, costUsd, deadline: deadline instanceof Date ? new Date(deadline.getTime()) : deadline };
  } catch (error) {
    return {
      get tokens(): never {
        throw error;
      },
    };
  }
}

/** The smaller of the two values of one member, or the only one that is known. */
function smallest(configured: number | undefined, caller: number | undefined): number | undefined {
  if (configured === undefined) return caller;
  return caller === undefined ? configured : Math.min(configured, caller);
}

/**
 * What is left for the call: the smallest of what the configured budgets leave and the caller's limit, with the caller's
 * deadline. Without a caller limit it is what the budgets leave.
 */
function withCallerLimit(configured: RemainingBudget | undefined, caller: RemainingBudget | undefined): RemainingBudget | undefined {
  if (caller === undefined) return configured;
  const tokens = smallest(configured?.tokens, caller.tokens);
  const costUsd = smallest(configured?.costUsd, caller.costUsd);
  const merged: RemainingBudget = {
    ...(tokens === undefined ? {} : { tokens }),
    ...(costUsd === undefined ? {} : { costUsd }),
    ...(caller.deadline === undefined ? {} : { deadline: caller.deadline }),
  };
  return configured === undefined && Object.keys(merged).length === 0 ? undefined : merged;
}

/**
 * Check the budgets that apply to one run before it validates or calls the provider. A global budget applies to
 * every run; a budget with `request` applies to a `completeRequest` call of that request name only. Spend is
 * counted from the run store over the period ending now, leaving out refused runs: runs, the sum of the four
 * token counts, and the sum of the reported USD costs (a run of unknown cost adds nothing to cost). A record with
 * `aggregatesChildRuns` counts as a run and adds no tokens and no cost, which its child runs add.
 *
 * Throws BUDGET_EXCEEDED naming the budget, its period, the limit and the current spend for the first limit
 * that is reached (`maxRuns`, `maxTokens`, `maxCostUsd`; spend at or over the limit); CONFIGURATION_INVALID when
 * the budgets or the store cannot be resolved; SOURCE_RESOLUTION_FAILED when the store cannot be read. The store
 * is read only when a budget with a spend limit applies. The read has no time limit of its own; CANCELLED when
 * `signal` is aborted before it ends.
 *
 * A caller's limit for this call is checked first, so neither the configuration nor the store is read for a call it
 * refuses: BUDGET_EXCEEDED naming the member when it is used up (`tokens` or `costUsd` of 0 or less, or a `deadline`
 * not after the current time), REQUEST_INVALID when a member is not a finite number or a valid Date. Otherwise the
 * allowance holds the smallest of the limit and what the budgets leave.
 */
export async function checkBudgets(options: BudgetCheckOptions = {}): Promise<BudgetAllowance> {
  if (options.callerLimit !== undefined) checkCallerLimit(options.callerLimit, options.now ?? new Date());
  const applicable = resolveBudgets(options).filter((budget) => appliesTo(budget, options.requestName));
  const limited = applicable.filter(hasSpendLimit);
  let remainingBudget: BudgetAllowance['remainingBudget'];
  if (limited.length > 0) {
    const spend = await untilAborted(options.signal, () => spendOf(limited, options.runStore, options.now ?? new Date(), options.signal));
    for (const budget of limited) {
      const hit = reached(budget, spend.get(budget)!);
      if (hit !== undefined) {
        throw new LlmFailure('BUDGET_EXCEEDED', 'budget', boundedMessage(`Budget '${budget.name}' (period ${budget.period!.text}) refuses the run: ${hit.limit} ${hit.value} is reached; current spend ${hit.spent}.`));
      }
    }
    remainingBudget = remainingOf(limited, spend);
  }
  remainingBudget = withCallerLimit(remainingBudget, options.callerLimit);
  const caps = applicable.flatMap((budget) => (budget.maxCallCostUsd === undefined ? [] : [budget.maxCallCostUsd]));
  return {
    ...(caps.length === 0 ? {} : { maxCallCostUsd: Math.min(...caps) }),
    ...(remainingBudget === undefined ? {} : { remainingBudget }),
  };
}
