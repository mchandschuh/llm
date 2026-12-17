import { existsSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type { Thinking } from '../types.js';
import { resolveRequestDirectories } from '../requests-config.js';
import { AmbiguousRequestFailure, loadRequestDirectory, locateRequest } from '../request-directory.js';
import type { RequestParameterAssignment } from '../request-parameters.js';

export type ResponseFormat = 'full' | 'raw';

/** The tool names of `llm agent --tools`, each selecting one workspace tool. */
export const AGENT_TOOL_NAMES = ['read', 'write', 'list', 'edit', 'run'] as const;
export type AgentToolName = typeof AGENT_TOOL_NAMES[number];

/** The usage line of `llm agent`, shared by the help and the usage errors. */
export const AGENT_USAGE = 'llm agent <prompt> [--workspace <dir>] [--tools read,write,list,edit,run] [--allow-command <exe>]... [--system <file>] [--max-rounds <n>] [--format=full|raw]';

export interface ParsedCliArguments {
  readonly debug: boolean;
  /** The `--tag key=value` pairs; present only when at least one was given. */
  readonly tags?: Readonly<Record<string, string>>;
  readonly format: ResponseFormat;
  readonly printChatId: boolean;
  readonly command: 'help' | 'version' | 'config' | 'prompt' | 'chat' | 'continue' | 'summarize' | 'req' | 'req-help' | 'agent' | 'agent-help';
  readonly prompt?: string;
  readonly chatId?: string;
  readonly requestPath?: string;
  readonly summarizePath?: string;
  readonly summarizeContent?: string;
  readonly summarizeProvider?: string;
  readonly summarizeModel?: string;
  readonly summarizeThinking?: Thinking;
  readonly requestName?: string;
  /** Set only on `llm agent` results: the workspace directory as given, defaulting to the current directory when absent. */
  readonly agentWorkspace?: string;
  readonly agentTools?: readonly AgentToolName[];
  readonly agentAllowCommands?: readonly string[];
  readonly agentSystem?: string;
  /** Absent means the default of 20 rounds. */
  readonly agentMaxRounds?: number;
  readonly requestParameters?: string;
  readonly requestAssignments?: readonly RequestParameterAssignment[];
  /** Set only when `llm req <request-name>` was given `--dry-run`. */
  readonly dryRun?: true;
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

const AGENT_OPTIONS = ['workspace', 'tools', 'allow-command', 'system', 'max-rounds'] as const;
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
  let maxRounds: number | undefined;
  for (let index = 1; index < args.length; index += 1) {
    const token = args[index]!;
    if (isHelpToken(token)) return { ...common, command: 'agent-help', exitCode: 0 };
    if (!token.startsWith('--')) {
      if (prompt !== undefined) return agentUsageError(common, 'exactly one prompt is allowed.');
      prompt = token;
      continue;
    }
    const separator = token.indexOf('=');
    const name = separator === -1 ? token.slice(2) : token.slice(2, separator);
    if (!(AGENT_OPTIONS as readonly string[]).includes(name)) return agentUsageError(common, `unknown option ${token.split('=', 1)[0]}.`);
    const option = name as AgentOption;
    const value = separator === -1 ? args[++index] : token.slice(separator + 1);
    if (value === undefined || value === '') return agentUsageError(common, `--${option} requires a value.`);
    if (option === 'allow-command') {
      allowCommands.push(value);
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
  if (common.printChatId) return agentUsageError(common, '--print-chat-id does not apply to an agent run.');
  if (prompt === undefined) return agentUsageError(common, 'a prompt is required.');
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
  };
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
  };
}

export async function parseCliArgumentsAsync(args: readonly string[]): Promise<ParsedCliArguments> {
  const parsed = parseFlags(args);
  const common: Common = { debug: parsed.debug, format: parsed.format, printChatId: parsed.printChatId, ...(parsed.tags === undefined ? {} : { tags: parsed.tags }) };
  if (!parsed.invalid && parsed.args[0] === 'req') return parseRequestArguments(parsed.args, common);
  return parseCliArguments(args);
}

export function parseCliArguments(args: readonly string[]): ParsedCliArguments {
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

  if (cleanArgs[0] === 'req') return { ...common, command: 'req', exitCode: 2 };

  const configMode = cleanArgs[0] === '--config';
  const requestPath = configMode ? cleanArgs[1] : cleanArgs[0];
  const valid = Boolean(requestPath) && (configMode ? cleanArgs.length === 2 : cleanArgs.length === 1);
  if (!valid) return { ...common, command: 'config', exitCode: 2 };
  if (configMode || existsSync(requestPath!) || extname(requestPath!) === '.json') return { ...common, command: 'config', requestPath };
  return { ...common, command: 'continue', prompt: requestPath };
}