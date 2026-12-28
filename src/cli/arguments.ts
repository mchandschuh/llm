import { existsSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type { Thinking } from '../types.js';
import { resolveRequestDirectories } from '../requests-config.js';
import { AmbiguousRequestFailure, loadRequestDirectory, locateRequest } from '../request-directory.js';
import type { RequestParameterAssignment } from '../request-parameters.js';
import { parseRunDuration, parseRunTime, type RunMetricFilter, type RunMetricOperator } from '../run-filter.js';
import type { RunSummaryGrouping } from '../run-summary.js';

export type ResponseFormat = 'full' | 'raw';

/** The tool names of `llm agent --tools`, each selecting one workspace tool. */
export const AGENT_TOOL_NAMES = ['read', 'write', 'list', 'edit', 'run'] as const;
export type AgentToolName = typeof AGENT_TOOL_NAMES[number];

/** The usage line of `llm agent`, shared by the help and the usage errors. */
export const AGENT_USAGE = 'llm agent <prompt> [--agent <name>] [--variant <variant>] [--workspace <dir>] [--tools read,write,list,edit,run] [--allow-command <exe>]... [--system <file>] [--max-rounds <n>] [--format=full|raw]';

/** The usage line of `llm variant promote`, shared by the help and the usage errors. */
export const VARIANT_PROMOTE_USAGE = 'llm variant promote <request-name> <variant>';
/** The usage line of `llm eval`, shared by the help and the usage errors. */
export const EVAL_USAGE = 'llm eval <request> [--variant <v>]... [--case <id>]...';

/** The usage line of `llm runs`, shared by the help and the usage errors. */
export const RUNS_USAGE = 'llm runs [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>] [--operation <id>] [--tag key=value]... [--metric <name>[<op><value>]] [--parent <run-id>] [--since <time>] [--until <time>] [--limit <n>] [--format=table|jsonl]';
/** The usage line of `llm runs summary`, in the usage errors of that command. */
export const RUNS_SUMMARY_USAGE = 'llm runs summary --by request|variant|model|provider|operation|tag:<key> [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>] [--operation <id>] [--tag key=value]... [--since <time>] [--until <time>] [--limit <n>] [--format=table|json]';
/** The usage line of `llm runs cache-reuse`, shared by the help and the usage errors. */
export const RUNS_CACHE_REUSE_USAGE = 'llm runs cache-reuse [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>] [--tag key=value]... [--since <time>] [--until <time>] [--limit <n>] [--export <file>] [--format=table|json]';
/** The usage line of `llm runs prune`, shared by the help and the usage errors. */
export const RUNS_PRUNE_USAGE = 'llm runs prune [--older-than <duration>] [--dry-run]';
/** The usage line of `llm runs show`. */
export const RUNS_SHOW_USAGE = 'llm runs show <run-id>';
/** The usage line of `llm runs export`, shared by the help and the usage errors. */
export const RUNS_EXPORT_USAGE = 'llm runs export [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>] [--operation <id>] [--tag key=value]... [--since <time>] [--until <time>] [--limit <n>] [--output <file>]';

export type RunsFormat = 'table' | 'jsonl';

/** The filter options of `llm runs` and `llm runs summary`; `since` and `until` are the time texts as given, already checked against `parseRunTime`. */
export interface RunsFilterArguments {
  readonly requestName?: string;
  readonly variant?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly status?: string;
  readonly tags?: Readonly<Record<string, string>>;
  /** The parsed `--metric <name>[<op><value>]`; only `llm runs` takes it, `llm runs summary` rejects it. */
  readonly metric?: RunMetricFilter;
  /** The `--parent <run-id>` of `llm runs`; `llm runs summary` rejects it. */
  readonly parent?: string;
  /** The `--operation <id>`: the runs of one operation. */
  readonly operation?: string;
  readonly since?: string;
  readonly until?: string;
  readonly limit?: number;
}

/** The options of `llm runs`. */
export interface RunsListArguments extends RunsFilterArguments {
  readonly format: RunsFormat;
}
/** The usage line of `llm feedback`, shared by the help and the usage errors. */
export const FEEDBACK_USAGE = 'llm feedback <run-id> --metric <name> --value <number> [--source consumer|person] [--note <text>]';

export type RunsSummaryFormat = 'table' | 'json';

/** The options of `llm runs prune`: `olderThan` is the duration text as given, already checked; absent means the configured retention. */
export interface RunsPruneArguments {
  readonly olderThan?: string;
  readonly dryRun: boolean;
}

/** The options of `llm runs export`: the filter options of `llm runs` and the file to write instead of stdout. */
export interface RunsExportArguments extends RunsFilterArguments {
  readonly output?: string;
}

export type RunsCacheReuseFormat = 'table' | 'json';

/** The options of `llm runs cache-reuse`: the filter options of `llm runs`, the export file to read instead of the store and the format. */
export interface RunsCacheReuseArguments extends RunsFilterArguments {
  readonly exportFile?: string;
  readonly format: RunsCacheReuseFormat;
}

/** The options of `llm runs summary`. */
export interface RunsSummaryArguments extends RunsFilterArguments {
  readonly by: RunSummaryGrouping;
  readonly format: RunsSummaryFormat;
}
/** The usage lines of `llm agent` sessions, shared by the help and the usage errors. */
export const AGENT_SESSION_USAGE = [
  'llm agent -c <prompt> [--print-chat-id] [the options of llm agent]',
  'llm agent --continue <prompt> [--max-rounds <n>] [--format=full|raw]',
] as const;

export interface ParsedCliArguments {
  readonly debug: boolean;
  /** The `--tag key=value` pairs; present only when at least one was given. */
  readonly tags?: Readonly<Record<string, string>>;
  readonly format: ResponseFormat;
  readonly printChatId: boolean;
  readonly command: 'help' | 'version' | 'config' | 'prompt' | 'chat' | 'continue' | 'summarize' | 'req' | 'req-help' | 'agent' | 'agent-help' | 'runs' | 'runs-show' | 'runs-summary' | 'runs-prune' | 'runs-export' | 'runs-cache-reuse' | 'runs-help' | 'feedback' | 'variant' | 'eval';
  readonly prompt?: string;
  readonly chatId?: string;
  readonly requestPath?: string;
  readonly summarizePath?: string;
  readonly summarizeContent?: string;
  readonly summarizeProvider?: string;
  readonly summarizeModel?: string;
  readonly summarizeThinking?: Thinking;
  readonly requestName?: string;
  /** Set only on `llm feedback` results: the run ID, the metric, the value, the source (default `consumer`) and the optional note. */
  readonly feedbackRunId?: string;
  readonly feedbackMetric?: string;
  readonly feedbackValue?: number;
  readonly feedbackSource?: 'consumer' | 'person';
  readonly feedbackNote?: string;
  /** Set only on `llm agent` results: the workspace directory as given, defaulting to the current directory when absent. */
  readonly agentWorkspace?: string;
  readonly agentTools?: readonly AgentToolName[];
  readonly agentAllowCommands?: readonly string[];
  readonly agentSystem?: string;
  /** Set only on `llm agent --agent <name>` results: the name of the definition that supplies the options not given. */
  readonly agentName?: string;
  /** Set only with `agentName`: the variant of the agent that `--variant` names. */
  readonly agentVariant?: string;
  /** Absent means the default of 20 rounds. */
  readonly agentMaxRounds?: number;
  /** Set only on `llm agent -c` results: the run is saved as a new agent session. */
  readonly agentStartSession?: true;
  /** Set only on `llm agent --continue` results: the run continues the agent session named by LLM_CHAT_ID. */
  readonly agentContinue?: true;
  readonly requestParameters?: string;
  readonly requestAssignments?: readonly RequestParameterAssignment[];
  /** Set only on `llm eval` results: the `--variant` and `--case` values in the order given. */
  readonly evalVariants?: readonly string[];
  readonly evalCases?: readonly string[];
  /** Set only on `llm runs` results. */
  readonly runsList?: RunsListArguments;
  /** Set only on `llm runs export` results. */
  readonly runsExport?: RunsExportArguments;
  /** Set only on `llm runs cache-reuse` results. */
  readonly runsCacheReuse?: RunsCacheReuseArguments;
  /** Set only on `llm runs summary` results. */
  readonly runsSummary?: RunsSummaryArguments;
  /** Set only on `llm runs prune` results. */
  readonly runsPrune?: RunsPruneArguments;
  /** Set only on `llm runs show` results. */
  readonly runId?: string;
  /** Set only on `llm variant promote` results: the variant to make the default of `requestName`. */
  readonly promoteVariant?: string;
  /** Set only when `llm req <request-name>` was given `--dry-run`. */
  readonly dryRun?: true;
  /** Set only when `llm req <request-name>` was given `--variant <variant>`. */
  readonly requestVariant?: string;
  readonly usageError?: string;
  /** A request-directory configuration failure or ambiguous request name found while parsing `llm req <request-name>`. */
  readonly configurationError?: string;
  readonly exitCode?: number;
}

type Common = { readonly debug: boolean; readonly format: ResponseFormat; readonly printChatId: boolean; readonly tags?: Readonly<Record<string, string>> };

function parseFlags(args: readonly string[]): Common & { readonly invalid: boolean; readonly args: string[] } {
  const cleanArgs: string[] = [];
  const tags = new Map<string, string>();
  let format: ResponseFormat = 'raw';
  let formatSpecified = false;
  let invalid = false;
  let debug = false;
  let printChatId = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--debug') {
      debug = true;
      continue;
    }
    if (arg === '--print-chat-id') {
      printChatId = true;
      continue;
    }
    if (arg === '--json') {
      invalid = true;
      continue;
    }
    if (arg === '--tag' || arg.startsWith('--tag=')) {
      // `key=value`, split at the first `=`: a missing `=`, an empty key and a key given twice are usage errors.
      const value = arg === '--tag' ? args[++index] : arg.slice('--tag='.length);
      const separator = value === undefined ? -1 : value.indexOf('=');
      if (value === undefined || separator <= 0 || tags.has(value.slice(0, separator))) invalid = true;
      else tags.set(value.slice(0, separator), value.slice(separator + 1));
      continue;
    }
    if (arg === '--format' || arg.startsWith('--format=')) {
      const value = arg === '--format' ? args[++index] : arg.slice('--format='.length);
      if (formatSpecified || (value !== 'full' && value !== 'raw')) {
        invalid = true;
      } else {
        format = value;
        formatSpecified = true;
      }
      continue;
    }
    cleanArgs.push(arg);
  }

  return {
    debug,
    format,
    printChatId,
    ...(tags.size === 0 ? {} : { tags: Object.fromEntries(tags) }),
    invalid,
    args: cleanArgs,
  };
}

function summarizeOptionValue(value: string): { readonly name: 'path' | 'content' | 'provider' | 'model' | 'thinking'; readonly value: string } | undefined {
  for (const name of ['path', 'content', 'provider', 'model', 'thinking'] as const) {
    const prefix = `--${name}=`;
    if (value.startsWith(prefix)) return { name, value: value.slice(prefix.length) };
  }
  return undefined;
}

const THINKING_VALUES = new Set<Thinking>(['minimal', 'low', 'medium', 'high', 'xhigh']);
const PROVIDER_PATTERN = /^[A-Za-z][A-Za-z0-9._-]*$/u;
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;

function parseSummarizeArguments(args: readonly string[], common: Common): ParsedCliArguments {
  if (common.printChatId) return { ...common, command: 'summarize', exitCode: 2 };
  let path: string | undefined;
  let content: string | undefined;
  let provider: string | undefined;
  let model: string | undefined;
  let thinking: Thinking | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index]!;
    const inline = summarizeOptionValue(argument);
    const option = inline ? inline.name : ['path', 'content', 'provider', 'model', 'thinking'].includes(argument.slice(2)) ? argument.slice(2) as 'path' | 'content' | 'provider' | 'model' | 'thinking' : undefined;
    if (!option) return { ...common, command: 'summarize', exitCode: 2 };
    const value = inline ? inline.value : args[++index];
    if (!value) return { ...common, command: 'summarize', exitCode: 2 };
    if (option === 'path') {
      if (path !== undefined || !value) return { ...common, command: 'summarize', exitCode: 2 };
      path = value;
    } else if (option === 'content') {
      if (content !== undefined || !value) return { ...common, command: 'summarize', exitCode: 2 };
      content = value;
    } else if (option === 'provider') {
      if (provider !== undefined || !PROVIDER_PATTERN.test(value)) return { ...common, command: 'summarize', exitCode: 2 };
      provider = value;
    } else if (option === 'model') {
      if (model !== undefined || !MODEL_PATTERN.test(value)) return { ...common, command: 'summarize', exitCode: 2 };
      model = value;
    } else {
      if (thinking !== undefined || !THINKING_VALUES.has(value as Thinking)) return { ...common, command: 'summarize', exitCode: 2 };
      thinking = value as Thinking;
    }
  }
  if ((path === undefined) === (content === undefined)) return { ...common, command: 'summarize', exitCode: 2 };
  return {
    ...common,
    command: 'summarize',
    ...(path !== undefined ? { summarizePath: path } : { summarizeContent: content }),
    ...(provider !== undefined ? { summarizeProvider: provider } : {}),
    ...(model !== undefined ? { summarizeModel: model } : {}),
    ...(thinking !== undefined ? { summarizeThinking: thinking } : {}),
  };
}

const FEEDBACK_OPTIONS = ['metric', 'value', 'source', 'note'] as const;
type FeedbackOption = typeof FEEDBACK_OPTIONS[number];
const JSON_NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/u;

function feedbackUsageError(common: Common, problem: string): ParsedCliArguments {
  return { ...common, command: 'feedback', usageError: `Usage: ${FEEDBACK_USAGE}: ${problem}`, exitCode: 2 };
}

function parseFeedbackArguments(args: readonly string[], common: Common): ParsedCliArguments {
  if (common.printChatId) return feedbackUsageError(common, '--print-chat-id does not apply to feedback.');
  if (common.tags !== undefined) return feedbackUsageError(common, '--tag does not apply to feedback.');
  let runId: string | undefined;
  const given = new Map<FeedbackOption, string>();
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith('--')) {
      if (runId !== undefined) return feedbackUsageError(common, 'exactly one run ID is allowed.');
      if (token === '') return feedbackUsageError(common, 'the run ID must not be empty.');
      runId = token;
      continue;
    }
    const separator = token.indexOf('=');
    const name = separator === -1 ? token.slice(2) : token.slice(2, separator);
    if (!(FEEDBACK_OPTIONS as readonly string[]).includes(name)) return feedbackUsageError(common, `unknown option ${token.split('=', 1)[0]}.`);
    const option = name as FeedbackOption;
    // The value is the next token whatever it starts with, so `--value -2.5` is a negative number.
    const value = separator === -1 ? args[++index] : token.slice(separator + 1);
    if (value === undefined || value === '') return feedbackUsageError(common, `--${option} requires a value.`);
    if (given.has(option)) return feedbackUsageError(common, `--${option} may be given once.`);
    given.set(option, value);
  }
  if (runId === undefined) return feedbackUsageError(common, 'a run ID is required.');
  const metric = given.get('metric');
  if (metric === undefined) return feedbackUsageError(common, '--metric is required.');
  const rawValue = given.get('value');
  if (rawValue === undefined) return feedbackUsageError(common, '--value is required.');
  const value = JSON_NUMBER.test(rawValue) ? Number(rawValue) : Number.NaN;
  if (!Number.isFinite(value)) return feedbackUsageError(common, '--value must be a number.');
  const source = given.get('source');
  if (source !== undefined && source !== 'consumer' && source !== 'person') return feedbackUsageError(common, '--source must be consumer or person.');
  const note = given.get('note');
  return {
    ...common,
    command: 'feedback',
    feedbackRunId: runId,
    feedbackMetric: metric,
    feedbackValue: value,
    ...(source === undefined ? {} : { feedbackSource: source }),
    ...(note === undefined ? {} : { feedbackNote: note }),
  };
}

const AGENT_OPTIONS = ['agent', 'variant', 'workspace', 'tools', 'allow-command', 'system', 'max-rounds'] as const;
type AgentOption = typeof AGENT_OPTIONS[number];

function agentUsageError(common: { readonly debug: boolean; readonly format: ResponseFormat; readonly printChatId: boolean }, problem: string): ParsedCliArguments {
  return { ...common, command: 'agent', usageError: `Usage: ${AGENT_USAGE}: ${problem}`, exitCode: 2 };
}

function parseAgentArguments(args: readonly string[], common: { readonly debug: boolean; readonly format: ResponseFormat; readonly printChatId: boolean }): ParsedCliArguments {
  let prompt: string | undefined;
  let workspace: string | undefined;
  let tools: readonly AgentToolName[] | undefined;
  const allowCommands: string[] = [];
  let system: string | undefined;
  let agentName: string | undefined;
  let agentVariant: string | undefined;
  let maxRounds: number | undefined;
  let start = false;
  let continuation = false;
  let sessionOption: string | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index]!;
    if (isHelpToken(token)) return { ...common, command: 'agent-help', exitCode: 0 };
    if (token === '-c') {
      if (start) return agentUsageError(common, '-c may be given once.');
      start = true;
      continue;
    }
    if (token === '--continue') {
      if (continuation) return agentUsageError(common, '--continue may be given once.');
      continuation = true;
      continue;
    }
    if (!token.startsWith('--')) {
      if (prompt !== undefined) return agentUsageError(common, 'exactly one prompt is allowed.');
      prompt = token;
      continue;
    }
    const separator = token.indexOf('=');
    const name = separator === -1 ? token.slice(2) : token.slice(2, separator);
    if (!(AGENT_OPTIONS as readonly string[]).includes(name)) return agentUsageError(common, `unknown option ${token.split('=', 1)[0]}.`);
    const option = name as AgentOption;
    if (option === 'agent' || option === 'workspace' || option === 'tools' || option === 'allow-command' || option === 'system') sessionOption ??= `--${option}`;
    const value = separator === -1 ? args[++index] : token.slice(separator + 1);
    if (value === undefined || value === '') return agentUsageError(common, `--${option} requires a value.`);
    if (option === 'allow-command') {
      allowCommands.push(value);
    } else if (option === 'agent') {
      if (agentName !== undefined) return agentUsageError(common, '--agent may be given once.');
      agentName = value;
    } else if (option === 'variant') {
      if (agentVariant !== undefined) return agentUsageError(common, '--variant may be given once.');
      agentVariant = value;
    } else if (option === 'workspace') {
      if (workspace !== undefined) return agentUsageError(common, '--workspace may be given once.');
      workspace = value;
    } else if (option === 'system') {
      if (system !== undefined) return agentUsageError(common, '--system may be given once.');
      system = value;
    } else if (option === 'tools') {
      if (tools !== undefined) return agentUsageError(common, '--tools may be given once.');
      const names = value.split(',');
      const unknown = names.find((entry) => !(AGENT_TOOL_NAMES as readonly string[]).includes(entry));
      if (unknown !== undefined) return agentUsageError(common, `unknown tool ${JSON.stringify(unknown)} in --tools; use ${AGENT_TOOL_NAMES.join(', ')}.`);
      tools = [...new Set(names as AgentToolName[])];
    } else {
      if (maxRounds !== undefined) return agentUsageError(common, '--max-rounds may be given once.');
      const parsed = /^[1-9][0-9]*$/u.test(value) ? Number(value) : Number.NaN;
      if (!Number.isSafeInteger(parsed)) return agentUsageError(common, '--max-rounds must be a positive integer.');
      maxRounds = parsed;
    }
  }
  if (start && continuation) return agentUsageError(common, '-c and --continue cannot be combined.');
  if (common.printChatId && !start) return agentUsageError(common, '--print-chat-id requires -c.');
  if (prompt === undefined) return agentUsageError(common, 'a prompt is required.');
  if (continuation) {
    if (agentVariant !== undefined) return agentUsageError(common, '--variant cannot be given with --continue; a continued session has no variant.');
    if (sessionOption !== undefined) return agentUsageError(common, `${sessionOption} cannot be given with --continue; the session stores its workspace, tools, allowlist and system prompt.`);
    return { ...common, command: 'agent', prompt, agentContinue: true, ...(maxRounds === undefined ? {} : { agentMaxRounds: maxRounds }) };
  }
  if (agentVariant !== undefined && agentName === undefined) return agentUsageError(common, '--variant requires --agent.');
  if (agentName !== undefined) {
    // The definition supplies what is not given; the run tool's allowlist is checked once the definition is loaded.
    return {
      ...common,
      command: 'agent',
      prompt,
      agentName,
      ...(agentVariant === undefined ? {} : { agentVariant }),
      ...(tools === undefined ? {} : { agentTools: tools }),
      ...(allowCommands.length === 0 ? {} : { agentAllowCommands: allowCommands }),
      ...(workspace === undefined ? {} : { agentWorkspace: workspace }),
      ...(system === undefined ? {} : { agentSystem: system }),
      ...(maxRounds === undefined ? {} : { agentMaxRounds: maxRounds }),
      ...(start ? { agentStartSession: true as const } : {}),
    };
  }
  const selected: readonly AgentToolName[] = tools ?? ['read', 'list'];
  if (selected.includes('run') && allowCommands.length === 0) return agentUsageError(common, 'the run tool requires at least one --allow-command.');
  return {
    ...common,
    command: 'agent',
    prompt,
    agentTools: selected,
    agentAllowCommands: allowCommands,
    ...(workspace === undefined ? {} : { agentWorkspace: workspace }),
    ...(system === undefined ? {} : { agentSystem: system }),
    ...(maxRounds === undefined ? {} : { agentMaxRounds: maxRounds }),
    ...(start ? { agentStartSession: true as const } : {}),
  };
}

/** `llm variant promote <request-name> <variant>` exactly; anything else is a usage error. */
function parseVariantArguments(args: readonly string[], common: Common): ParsedCliArguments {
  const [, subcommand, requestName, variant, ...rest] = args;
  if (subcommand !== 'promote' || !requestName || !variant || rest.length > 0) {
    return { ...common, command: 'variant', usageError: `Usage: ${VARIANT_PROMOTE_USAGE}`, exitCode: 2 };
  }
  return { ...common, command: 'variant', requestName, promoteVariant: variant };
}

const EVAL_OPTIONS = ['variant', 'case'] as const;

function evalUsageError(problem: string): ParsedCliArguments {
  return { ...runsCommon(), command: 'eval', usageError: `Usage: ${EVAL_USAGE}: ${problem}`, exitCode: 2 };
}

/** `llm eval <request> [--variant <v>]... [--case <id>]...`: one request name and the repeatable options, each with a value. */
function parseEvalArguments(args: readonly string[]): ParsedCliArguments {
  let requestName: string | undefined;
  const variants: string[] = [];
  const cases: string[] = [];
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith('-')) {
      if (requestName !== undefined) return evalUsageError('exactly one request name is allowed.');
      requestName = token;
      continue;
    }
    const separator = token.indexOf('=');
    const name = separator === -1 ? token.replace(/^-+/u, '') : token.slice(2, separator);
    if (!token.startsWith('--') || !(EVAL_OPTIONS as readonly string[]).includes(name)) return evalUsageError(`unknown option ${token.split('=', 1)[0]}.`);
    const value = separator === -1 ? args[++index] : token.slice(separator + 1);
    if (value === undefined || value === '' || value.startsWith('--')) return evalUsageError(`--${name} requires a value.`);
    (name === 'variant' ? variants : cases).push(value);
  }
  if (requestName === undefined) return evalUsageError('a request name is required.');
  return { ...runsCommon(), command: 'eval', requestName, evalVariants: variants, evalCases: cases };
}

const RUNS_FILTER_OPTIONS = ['request', 'variant', 'model', 'provider', 'status', 'operation', 'tag', 'since', 'until', 'limit', 'format'] as const;
/** The options `llm runs` accepts; a test reads these names to check the usage line of `llm runs`. */
export const RUNS_OPTIONS = [...RUNS_FILTER_OPTIONS, 'metric', 'parent'] as const;
const RUNS_SUMMARY_OPTIONS = [...RUNS_FILTER_OPTIONS, 'by'] as const;
/** The filter options of `llm runs` (not `--metric`, as for `llm runs summary`), and `--output` instead of `--format`. */
const RUNS_EXPORT_OPTIONS = [...RUNS_FILTER_OPTIONS.filter((name) => name !== 'format'), 'output'] as const;

/** The filter options of `llm runs` without `--operation`, `--export` and `--format`. */
const RUNS_CACHE_REUSE_OPTIONS = [...RUNS_FILTER_OPTIONS.filter((name) => name !== 'operation'), 'export'] as const;

/** The metric pattern of signal/v1, and the characters it is made of (the longest prefix of the option value that is a name). */
const METRIC_NAME = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*$/u;
const METRIC_NAME_PREFIX = /^[A-Za-z0-9_.-]*/u;
const METRIC_OPERATORS: readonly RunMetricOperator[] = ['<=', '>=', '!=', '=', '<', '>'];

/** `<name>[<op><value>]`: the metric filter of a `--metric` value, or the problem with it. */
function parseMetric(text: string): RunMetricFilter | string {
  const form = '--metric must be <name>[<op><value>]: a signal metric name, then optionally one of =, !=, <, <=, > or >= and a number.';
  const prefix = METRIC_NAME_PREFIX.exec(text)![0];
  if (!METRIC_NAME.test(prefix)) return form;
  const rest = text.slice(prefix.length);
  if (rest === '') return { name: prefix };
  const op = METRIC_OPERATORS.find((candidate) => rest.startsWith(candidate));
  if (op === undefined) return form;
  const number = rest.slice(op.length);
  if (!JSON_NUMBER.test(number) || !Number.isFinite(Number(number))) return form;
  return { name: prefix, op, value: Number(number) };
}

function runsUsageError(usage: string, problem: string): ParsedCliArguments {
  return { ...runsCommon(), command: 'runs', usageError: `Usage: ${usage}: ${problem}`, exitCode: 2 };
}

function runsCommon(): Common {
  return { debug: false, format: 'raw', printChatId: false };
}

interface RunsOptions {
  /** Every option given once, by name, with its value as given; `tag` is in `tags` instead. */
  readonly given: ReadonlyMap<string, string>;
  readonly filter: RunsFilterArguments;
}

/**
 * The options of `llm runs` and the commands under it, read from `args` after index `from`: each takes its value as the next
 * argument or after `=`, an option may be given once (`--tag` once for each key), and the filter values are checked. The
 * result is a usage error when something is invalid; the `format` and `by` values are left to the caller.
 */
function parseRunsOptions(args: readonly string[], from: number, allowed: readonly string[], usage: string): RunsOptions | ParsedCliArguments {
  const given = new Map<string, string>();
  const tags = new Map<string, string>();
  for (let index = from; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith('--')) return runsUsageError(usage, `unexpected argument ${JSON.stringify(token)}.`);
    const separator = token.indexOf('=');
    const name = separator === -1 ? token.slice(2) : token.slice(2, separator);
    if (!allowed.includes(name)) return runsUsageError(usage, `unknown option ${token.split('=', 1)[0]}.`);
    let value: string | undefined;
    if (separator !== -1) {
      value = token.slice(separator + 1);
    } else {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        index += 1;
      }
    }
    if (value === undefined || value === '') return runsUsageError(usage, `--${name} requires a value.`);
    if (name === 'tag') {
      const equals = value.indexOf('=');
      if (equals <= 0) return runsUsageError(usage, '--tag must be key=value with a non-empty key.');
      const key = value.slice(0, equals);
      if (tags.has(key)) return runsUsageError(usage, `--tag key ${JSON.stringify(key)} may be given once.`);
      tags.set(key, value.slice(equals + 1));
      continue;
    }
    if (given.has(name)) return runsUsageError(usage, `--${name} may be given once.`);
    given.set(name, value);
  }
  const metricText = given.get('metric');
  const metric = metricText === undefined ? undefined : parseMetric(metricText);
  if (typeof metric === 'string') return runsUsageError(usage, metric);
  const now = new Date();
  for (const option of ['since', 'until'] as const) {
    const text = given.get(option);
    if (text !== undefined && parseRunTime(text, now) === undefined) return runsUsageError(usage, `--${option} must be an ISO 8601 date or timestamp, or a duration such as 24h or 7d.`);
  }
  const since = given.get('since');
  const until = given.get('until');
  if (since !== undefined && until !== undefined && parseRunTime(since, now)!.getTime() > parseRunTime(until, now)!.getTime()) {
    return runsUsageError(usage, '--since must not be after --until.');
  }
  const limitText = given.get('limit');
  const limit = limitText === undefined ? undefined : /^[1-9][0-9]*$/u.test(limitText) ? Number(limitText) : Number.NaN;
  if (limit !== undefined && !Number.isSafeInteger(limit)) return runsUsageError(usage, '--limit must be a positive integer.');
  return {
    given,
    filter: {
      ...(metric === undefined ? {} : { metric }),
      ...(given.has('request') ? { requestName: given.get('request')! } : {}),
      ...(given.has('variant') ? { variant: given.get('variant')! } : {}),
      ...(given.has('model') ? { model: given.get('model')! } : {}),
      ...(given.has('provider') ? { provider: given.get('provider')! } : {}),
      ...(given.has('status') ? { status: given.get('status')! } : {}),
      ...(given.has('parent') ? { parent: given.get('parent')! } : {}),
      ...(given.has('operation') ? { operation: given.get('operation')! } : {}),
      ...(tags.size === 0 ? {} : { tags: Object.fromEntries(tags) }),
      ...(since === undefined ? {} : { since }),
      ...(until === undefined ? {} : { until }),
      ...(limit === undefined ? {} : { limit }),
    },
  };
}

/** `llm runs prune [--older-than <duration>] [--dry-run]`: each option once, `--older-than` taking its value as the next argument or after `=`. */
function parseRunsPruneArguments(args: readonly string[]): ParsedCliArguments {
  let olderThan: string | undefined;
  let dryRun = false;
  for (let index = 2; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith('--')) return runsUsageError(RUNS_PRUNE_USAGE, `unexpected argument ${JSON.stringify(token)}.`);
    const separator = token.indexOf('=');
    const name = separator === -1 ? token.slice(2) : token.slice(2, separator);
    if (name === 'dry-run') {
      if (separator !== -1) return runsUsageError(RUNS_PRUNE_USAGE, '--dry-run takes no value.');
      if (dryRun) return runsUsageError(RUNS_PRUNE_USAGE, '--dry-run may be given once.');
      dryRun = true;
      continue;
    }
    if (name !== 'older-than') return runsUsageError(RUNS_PRUNE_USAGE, `unknown option ${token.split('=', 1)[0]}.`);
    let value: string | undefined;
    if (separator !== -1) {
      value = token.slice(separator + 1);
    } else {
      const next = args[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        index += 1;
      }
    }
    if (value === undefined || value === '') return runsUsageError(RUNS_PRUNE_USAGE, '--older-than requires a value.');
    if (olderThan !== undefined) return runsUsageError(RUNS_PRUNE_USAGE, '--older-than may be given once.');
    if (parseRunDuration(value) === undefined) return runsUsageError(RUNS_PRUNE_USAGE, '--older-than must be a duration: a positive integer and one unit of s, m, h, d or w, for example 30d.');
    olderThan = value;
  }
  return { ...runsCommon(), command: 'runs-prune', runsPrune: { ...(olderThan === undefined ? {} : { olderThan }), dryRun } };
}

const RUNS_SUMMARY_GROUPING = /^(?:request|variant|model|provider|operation|tag:.+)$/u;

/** `llm runs summary ...`: the filter options of `llm runs`, `--by` and `--format=table|json`. */
function parseRunsSummaryArguments(args: readonly string[]): ParsedCliArguments {
  const options = parseRunsOptions(args, 2, RUNS_SUMMARY_OPTIONS, RUNS_SUMMARY_USAGE);
  if (!('given' in options)) return options;
  const by = options.given.get('by');
  if (by === undefined) return runsUsageError(RUNS_SUMMARY_USAGE, '--by is required.');
  if (!RUNS_SUMMARY_GROUPING.test(by)) return runsUsageError(RUNS_SUMMARY_USAGE, '--by must be request, variant, model, provider, operation or tag:<key>.');
  const format = options.given.get('format') ?? 'table';
  if (format !== 'table' && format !== 'json') return runsUsageError(RUNS_SUMMARY_USAGE, '--format must be table or json.');
  return { ...runsCommon(), command: 'runs-summary', runsSummary: { ...options.filter, by: by as RunSummaryGrouping, format } };
}

/** `llm runs export ...`: the filter options of `llm runs` and `--output <file>`; `--format` is not an option of it. */
function parseRunsExportArguments(args: readonly string[]): ParsedCliArguments {
  const options = parseRunsOptions(args, 2, RUNS_EXPORT_OPTIONS, RUNS_EXPORT_USAGE);
  if (!('given' in options)) return options;
  const output = options.given.get('output');
  return { ...runsCommon(), command: 'runs-export', runsExport: { ...options.filter, ...(output === undefined ? {} : { output }) } };
}

/** `llm runs cache-reuse ...`: the filter options of `llm runs`, `--export <file>` and `--format=table|json`. */
function parseRunsCacheReuseArguments(args: readonly string[]): ParsedCliArguments {
  const options = parseRunsOptions(args, 2, RUNS_CACHE_REUSE_OPTIONS, RUNS_CACHE_REUSE_USAGE);
  if (!('given' in options)) return options;
  const format = options.given.get('format') ?? 'table';
  if (format !== 'table' && format !== 'json') return runsUsageError(RUNS_CACHE_REUSE_USAGE, '--format must be table or json.');
  const exportFile = options.given.get('export');
  return { ...runsCommon(), command: 'runs-cache-reuse', runsCacheReuse: { ...options.filter, ...(exportFile === undefined ? {} : { exportFile }), format } };
}

/**
 * `llm runs ...`, parsed before the common flags are, because `--format` takes `table` or `jsonl` here and `--tag`
 * is a filter. Each option takes its value as the next argument or after `=`; `-h` and `--help` count only directly
 * after `runs`.
 */
function parseRunsArguments(args: readonly string[]): ParsedCliArguments {
  const second = args[1];
  if (second === '-h' || second === '--help') return { ...runsCommon(), command: 'runs-help', exitCode: 0 };
  if (second === 'show') {
    const rest = args.slice(2);
    if (rest.length === 0 || rest[0] === '') return runsUsageError(RUNS_SHOW_USAGE, 'a run ID is required.');
    if (rest.length > 1) return runsUsageError(RUNS_SHOW_USAGE, 'exactly one run ID is allowed.');
    if (rest[0]!.startsWith('-')) return runsUsageError(RUNS_SHOW_USAGE, `unknown option ${rest[0]!.split('=', 1)[0]}.`);
    return { ...runsCommon(), command: 'runs-show', runId: rest[0] };
  }
  if (second === 'summary') return parseRunsSummaryArguments(args);
  if (second === 'prune') return parseRunsPruneArguments(args);
  if (second === 'export') return parseRunsExportArguments(args);
  if (second === 'cache-reuse') return parseRunsCacheReuseArguments(args);
  const options = parseRunsOptions(args, 1, RUNS_OPTIONS, RUNS_USAGE);
  if (!('given' in options)) return options;
  const format = options.given.get('format') ?? 'table';
  if (format !== 'table' && format !== 'jsonl') return runsUsageError(RUNS_USAGE, '--format must be table or jsonl.');
  return { ...runsCommon(), command: 'runs', runsList: { ...options.filter, format } };
}

function parameterRoots(schema: Record<string, unknown> | undefined): readonly string[] {
  if (!schema || !schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) return [];
  return Object.keys(schema.properties as Record<string, unknown>);
}

function assignmentPath(value: string, roots: readonly string[]): string | undefined {
  if (!value.startsWith('--p-')) return undefined;
  const path = value.slice('--p-'.length).split('=', 1)[0];
  if (!path) return undefined;
  return roots.some((root) => path === root || path.startsWith(`${root}.`) || path.startsWith(`${root}[`)) ? path : undefined;
}

function parameterPath(value: string, roots: readonly string[]): string | undefined {
  const path = value.startsWith('--') ? value.slice(2).split('=', 1)[0] : value;
  if (!path || path.startsWith('p-')) return undefined;
  return roots.some((root) => path === root || path.startsWith(`${root}.`) || path.startsWith(`${root}[`)) ? path : undefined;
}

function missingParameterPrefixError(token: string, path: string): string {
  const separator = token.indexOf('=');
  const suggestion = separator === -1 ? `--p-${path} <value>` : `--p-${path}=${token.slice(separator + 1)}`;
  return `Option '${token}' is a request parameter. Request parameters must use the '--p-' prefix; use '${suggestion}'.`;
}

function isHelpToken(token: string): boolean {
  return token === '-h' || token === '--help';
}

async function parseRequestArguments(args: readonly string[], common: Common): Promise<ParsedCliArguments> {
  if (args.length < 2) return { ...common, command: 'req', exitCode: 2 };
  // Help is recognized only immediately after `req` (listing) or after the request name (request help).
  if (isHelpToken(args[1]!)) return { ...common, command: 'req-help' };
  if (args.length >= 3 && isHelpToken(args[2]!)) return { ...common, command: 'req-help', requestName: args[1]! };
  if (common.printChatId) return { ...common, command: 'req', exitCode: 2 };
  const requestName = args[1]!;
  let requestsDirectories: readonly string[];
  try {
    requestsDirectories = await resolveRequestDirectories();
  } catch (error) {
    return { ...common, command: 'req', requestName, configurationError: error instanceof Error ? error.message : 'The llm request configuration is invalid.' };
  }
  let loaded;
  try {
    loaded = await loadRequestDirectory(await locateRequest(requestsDirectories, requestName), requestName);
  } catch (error) {
    if (error instanceof AmbiguousRequestFailure) return { ...common, command: 'req', requestName, configurationError: error.message };
    return { ...common, command: 'req', exitCode: 2 };
  }
  const roots = parameterRoots(loaded.assets.parametersSchema?.value);
  let parameters: string | undefined;
  const assignments: RequestParameterAssignment[] = [];
  let dryRun = false;
  let variant: string | undefined;
  for (let index = 2; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (token === '--parameters' || token.startsWith('--parameters=')) {
      if (parameters !== undefined) return { ...common, command: 'req', exitCode: 2 };
      parameters = token === '--parameters' ? args[++index] : token.slice('--parameters='.length);
      if (!parameters) return { ...common, command: 'req', exitCode: 2 };
      continue;
    }
    if (token === '--variant' || token.startsWith('--variant=')) {
      if (variant !== undefined) return { ...common, command: 'req', exitCode: 2 };
      variant = token === '--variant' ? args[++index] : token.slice('--variant='.length);
      // A variant name never starts with `-`, so an option in its place means the value is missing.
      if (!variant || variant.startsWith('-')) return { ...common, command: 'req', exitCode: 2 };
      continue;
    }
    const pathToken = assignmentPath(token, roots);
    if (pathToken === undefined) {
      const unprefixedPath = parameterPath(token, roots);
      return unprefixedPath === undefined
        ? { ...common, command: 'req', exitCode: 2 }
        : { ...common, command: 'req', usageError: missingParameterPrefixError(token, unprefixedPath), exitCode: 2 };
    }
    const separator = token.indexOf('=');
    const value = separator === -1 ? args[index + 1] : token.slice(separator + 1);
    if (!value) return { ...common, command: 'req', exitCode: 2 };
    if (separator === -1) index += 1;
    assignments.push({ path: pathToken, value });
  }
  return {
    ...common,
    command: 'req',
    requestName,
    ...(parameters === undefined ? {} : { requestParameters: parameters }),
    ...(assignments.length === 0 ? {} : { requestAssignments: assignments }),
    ...(dryRun ? { dryRun: true as const } : {}),
    ...(variant === undefined ? {} : { requestVariant: variant }),
  };
}

export async function parseCliArgumentsAsync(args: readonly string[]): Promise<ParsedCliArguments> {
  const parsed = parseFlags(args);
  const common: Common = { debug: parsed.debug, format: parsed.format, printChatId: parsed.printChatId, ...(parsed.tags === undefined ? {} : { tags: parsed.tags }) };
  if (!parsed.invalid && parsed.args[0] === 'req') return parseRequestArguments(parsed.args, common);
  return parseCliArguments(args);
}

export function parseCliArguments(args: readonly string[]): ParsedCliArguments {
  // `runs` selects its command before any other argument is read: its `--format` and `--tag` are not the common flags.
  if (args[0] === 'runs') return parseRunsArguments(args);
  // `eval` selects its command the same way: its options are its own, and `--tag`, `--format` and `--debug` are unknown to it.
  if (args[0] === 'eval') return parseEvalArguments(args);
  const parsed = parseFlags(args);
  const cleanArgs = parsed.args;
  const common: Common = { debug: parsed.debug, format: parsed.format, printChatId: parsed.printChatId, ...(parsed.tags === undefined ? {} : { tags: parsed.tags }) };
  if (parsed.invalid) return { ...common, command: 'config', exitCode: 2 };
  if (cleanArgs.length === 0 || cleanArgs[0] === '--help' || cleanArgs[0] === '-h') return { ...common, command: 'help', exitCode: 0 };
  if (cleanArgs[0] === '--version' || cleanArgs[0] === '-v') return { ...common, command: 'version', exitCode: 0 };

  if (cleanArgs[0] === '-p' || cleanArgs[0] === '--prompt') {
    if (cleanArgs.length !== 2 || !cleanArgs[1]) return { ...common, command: 'prompt', exitCode: 2 };
    return { ...common, command: 'prompt', prompt: cleanArgs[1] };
  }

  if (cleanArgs[0] === '-c' || cleanArgs[0] === '--chat') {
    const chatIdIndex = cleanArgs.indexOf('--chat-id');
    const chatId = chatIdIndex >= 0 ? cleanArgs[chatIdIndex + 1] : undefined;
    const promptArgs = cleanArgs
      .filter((_arg, index) => chatIdIndex < 0 || (index !== chatIdIndex && index !== chatIdIndex + 1))
      .slice(1);
    if (chatIdIndex >= 0 && (!chatId || promptArgs.length !== 1)) return { ...common, command: 'chat', exitCode: 2 };
    if (promptArgs.length !== 1) return { ...common, command: 'chat', exitCode: 2 };
    return { ...common, command: 'chat', prompt: promptArgs[0], ...(chatId ? { chatId } : {}) };
  }

  if (cleanArgs[0] === 'summarize') return parseSummarizeArguments(cleanArgs, common);

  if (cleanArgs[0] === 'agent') return parseAgentArguments(cleanArgs, common);

  if (cleanArgs[0] === 'feedback') return parseFeedbackArguments(cleanArgs, common);
  if (cleanArgs[0] === 'variant') return parseVariantArguments(cleanArgs, common);

  if (cleanArgs[0] === 'req') return { ...common, command: 'req', exitCode: 2 };

  const configMode = cleanArgs[0] === '--config';
  const requestPath = configMode ? cleanArgs[1] : cleanArgs[0];
  const valid = Boolean(requestPath) && (configMode ? cleanArgs.length === 2 : cleanArgs.length === 1);
  if (!valid) return { ...common, command: 'config', exitCode: 2 };
  if (configMode || existsSync(requestPath!) || extname(requestPath!) === '.json') return { ...common, command: 'config', requestPath };
  return { ...common, command: 'continue', prompt: requestPath };
}