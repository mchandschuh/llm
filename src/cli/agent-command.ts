import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadAgentDefinition, resolveAgentDirectories, type AgentDefinition } from '../agent-definition.js';
import { DEFAULT_AGENT_SYSTEM_PROMPT, runAgentSession, type AgentProviderSettings, type AgentRun } from '../agent.js';
import { ChatSessionStoreFactory, createChatSessionStoreFor, isAgentSession, resolveChatSessionStore, type AgentSessionSettings, type ChatSessionStore, type ChatSessionStoreConfig } from '../chat-session-store.js';
import { boundedMessage } from '../errors.js';
import { composePrompt } from '../prompt.js';
import type { RunStore } from '../run-store.js';
import { REQUEST_SCHEMA, type LlmChatMessage, type LlmProvider, type LlmRequest, type ToolDefinition } from '../types.js';
import { createWorkspaceTools } from '../workspace-tools.js';
import { AGENT_USAGE, type AgentToolName, type ResponseFormat } from './arguments.js';
import { configurationErrorLine, newChatId } from './chat-command.js';
import { debugSink, printUsageError, type OutputWriter } from './output.js';

export interface AgentCommandOptions {
  readonly prompt: string;
  /** The name of the definition `<dir>/<name>/agent.md` of `agentDirectories` that supplies the options not given; not used with `session: 'continue'`. */
  readonly agent?: string;
  /** The workspace directory; the current directory when omitted. */
  readonly workspace?: string;
  /** The tools to offer; `read` and `list` when omitted. Not used with `session: 'continue'`, which reuses the stored ones. */
  readonly tools?: readonly AgentToolName[];
  readonly allowCommands?: readonly string[];
  /** The path of the file that holds the system prompt. */
  readonly system?: string;
  readonly maxRounds?: number;
  readonly debug: boolean;
  readonly format?: ResponseFormat;
  /** `start` saves the run as a new agent session; `continue` continues the one named by LLM_CHAT_ID. */
  readonly session?: 'start' | 'continue';
  /** With `session: 'start'`: print the chat ID as `llm -c` does and send the run's own output to stderr. */
  readonly printChatId?: boolean;
  readonly sessionStoreConfig?: ChatSessionStoreConfig;
  readonly sessionStore?: ChatSessionStore;
  readonly provider?: LlmProvider;
  /** The run store the records of a run go to; the configured store when omitted. */
  readonly runStore?: RunStore;
  readonly write?: OutputWriter;
  readonly writeError?: OutputWriter;
  readonly writeHandoff?: OutputWriter;
}

/** The tool each `--tools` name selects. */
const TOOL_NAMES: Readonly<Record<AgentToolName, string>> = {
  read: 'read_file',
  write: 'write_file',
  list: 'list_directory',
  edit: 'edit_file',
  run: 'run_command',
};

function usage(problem: string, writeError: OutputWriter | undefined): number {
  return printUsageError(`Usage: ${AGENT_USAGE}: ${problem}`, writeError);
}

/** Prints the run: the answer or the document of a final answer on `write`, every other outcome as a document on stderr. */
function printRun(run: AgentRun, format: ResponseFormat, write: OutputWriter, writeError: OutputWriter): number {
  const text = JSON.stringify(run, null, 2);
  if (run.stopReason === 'final_answer') {
    write(format === 'raw' ? run.output ?? '' : `${text}\n`);
    return 0;
  }
  writeError(`${text}\n`);
  return 1;
}

function configurationError(message: string, writeError: OutputWriter): number {
  writeError(`${configurationErrorLine(boundedMessage(message))}\n`);
  return 1;
}

/** Creates the workspace tools of a root, or undefined when it is not an existing directory. */
async function workspaceTools(root: string, allowCommands: readonly string[]) {
  try {
    if (!(await stat(root)).isDirectory()) return undefined;
    return createWorkspaceTools({ root, allowCommands });
  } catch {
    return undefined;
  }
}

function selectTools(workspace: NonNullable<Awaited<ReturnType<typeof workspaceTools>>>, names: readonly AgentToolName[]): ToolDefinition[] {
  const selected = new Set(names.map((tool) => TOOL_NAMES[tool]));
  return workspace.tools.filter((tool) => selected.has(tool.name));
}

async function openStore(options: AgentCommandOptions): Promise<ChatSessionStore> {
  if (options.sessionStore !== undefined) return options.sessionStore;
  return options.sessionStoreConfig === undefined ? resolveChatSessionStore() : createChatSessionStoreFor(options.sessionStoreConfig);
}

/** The first message of an agent run and the request every provider call of the session is built from. */
function sessionRequest(prompt: string): LlmRequest {
  return { schema: REQUEST_SCHEMA, task: prompt, systemPrompt: null };
}

/**
 * `llm agent`: runs the bounded loop over the workspace tools. The workspace and the
 * system file are checked before any provider call; an invalid one is a usage error.
 *
 * With `agent` the definition of that name is loaded first, from the configured `agentDirectories`: its tools,
 * allowlist, round limit and system prompt are used for each of `tools`, `allowCommands`, `maxRounds` and `system`
 * that is not given, its provider, model and thinking are those of every provider call, and every run record of the
 * run has the agent name as its request name. A definition that cannot be loaded is a configuration_error before
 * any provider call.
 *
 * With `session: 'start'` the run is saved as a new agent session at its end, and with
 * `session: 'continue'` it continues the session named by LLM_CHAT_ID with the workspace,
 * tools and allowlist that session stored, and extends it.
 */
export async function runAgentCommand(options: AgentCommandOptions): Promise<number> {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const writeError = options.writeError ?? ((text: string) => process.stderr.write(text));
  const writeHandoff = options.writeHandoff ?? ((text: string) => process.stdout.write(text));
  const continuation = options.session === 'continue';
  const saving = options.session !== undefined;
  const printChatId = options.session === 'start' && options.printChatId === true;

  let store: ChatSessionStore | undefined;
  if (saving) {
    try {
      store = await openStore(options);
    } catch (error) {
      return configurationError(error instanceof Error ? error.message : 'The chat session store could not be opened.', writeError);
    }
  }

  let chatId: string | undefined;
  let request: LlmRequest;
  let settings: AgentSessionSettings;
  let history: LlmChatMessage[];
  let tools: ToolDefinition[];
  let invoker;
  let providerSettings: AgentProviderSettings | undefined;
  let rounds = options.maxRounds;
  if (continuation) {
    const requested = process.env.LLM_CHAT_ID;
    if (!requested) return configurationError('No active agent session. Start one with llm agent -c <prompt> --print-chat-id.', writeError);
    let persisted;
    try {
      chatId = ChatSessionStoreFactory.validateChatId(requested);
      persisted = await store!.load(chatId);
    } catch (error) {
      return configurationError(error instanceof Error ? error.message : 'The agent session could not be loaded.', writeError);
    }
    if (!persisted) return configurationError(`No valid agent session was found for LLM_CHAT_ID=${chatId}. Start a new session with llm agent -c <prompt>.`, writeError);
    if (!isAgentSession(persisted)) return configurationError(`LLM_CHAT_ID=${chatId} names a chat session, which llm agent --continue cannot continue. Continue it with llm <prompt>.`, writeError);
    const workspace = await workspaceTools(persisted.agent.workspace, persisted.agent.allowCommands);
    if (!workspace) return configurationError(`The workspace of the agent session ${chatId} is not an existing directory: ${persisted.agent.workspace}.`, writeError);
    request = persisted.request;
    settings = persisted.agent;
    tools = selectTools(workspace, settings.tools);
    invoker = workspace.invoker;
    history = [...persisted.history, { role: 'user', content: composePrompt({ task: options.prompt, files: [] }) }];
  } else {
    let definition: AgentDefinition | undefined;
    if (options.agent !== undefined) {
      try {
        definition = await loadAgentDefinition(await resolveAgentDirectories(), options.agent);
      } catch (error) {
        return configurationError(error instanceof Error ? error.message : 'The agent definition could not be loaded.', writeError);
      }
    }
    const root = resolve(options.workspace ?? process.cwd());
    try {
      if (!(await stat(root)).isDirectory()) return usage('--workspace is not a directory.', writeError);
    } catch {
      return usage('--workspace is not an existing directory.', writeError);
    }
    let system: string | undefined;
    if (options.system !== undefined) {
      try {
        system = await readFile(resolve(options.system), 'utf8');
      } catch {
        return usage('--system file cannot be read.', writeError);
      }
    }
    const names = options.tools ?? definition?.tools ?? ['read', 'list'];
    const allowCommands = options.allowCommands !== undefined && options.allowCommands.length > 0 ? options.allowCommands : definition?.allowCommands ?? [];
    if (definition !== undefined && names.includes('run') && allowCommands.length === 0) return usage('the run tool requires at least one --allow-command.', writeError);
    if (definition !== undefined) {
      rounds = options.maxRounds ?? definition.maxRounds;
      providerSettings = {
        ...(definition.provider === undefined ? {} : { provider: definition.provider }),
        ...(definition.model === undefined ? {} : { model: definition.model }),
        ...(definition.thinking === undefined ? {} : { thinking: definition.thinking }),
      };
    }
    const workspace = await workspaceTools(root, allowCommands);
    if (!workspace) return usage('--workspace is not an existing directory.', writeError);
    request = sessionRequest(options.prompt);
    settings = { workspace: root, tools: names, allowCommands };
    tools = selectTools(workspace, names);
    invoker = workspace.invoker;
    history = [
      { role: 'system', content: system ?? definition?.systemPrompt ?? DEFAULT_AGENT_SYSTEM_PROMPT },
      { role: 'user', content: options.prompt },
    ];
    if (saving) chatId = newChatId();
  }

  const result = await runAgentSession({
    task: request.task,
    history,
    tools,
    invoker,
    ...(rounds === undefined ? {} : { maxRounds: rounds }),
    ...(providerSettings === undefined ? {} : { settings: providerSettings }),
    ...(options.agent === undefined || continuation ? {} : { requestName: options.agent }),
    ...(options.runStore === undefined ? {} : { runStore: options.runStore }),
    provider: options.provider,
    debug: debugSink(options.debug),
  });
  const exitCode = printRun(result.run, options.format ?? 'raw', printChatId ? writeError : write, writeError);
  if (!saving || !result.reachedProvider) return exitCode;
  try {
    await store!.save({ chatId: chatId!, request, agent: settings, history: result.history });
  } catch (error) {
    writeError(`${JSON.stringify({ status: 'input_invalid', errors: [{ code: 'REQUEST_INVALID', phase: 'request', message: boundedMessage(error instanceof Error ? error.message : 'The agent session could not be saved.') }] })}\n`);
    return 1;
  }
  if (printChatId) writeHandoff(`export LLM_CHAT_ID=${JSON.stringify(chatId)}\n`);
  return exitCode;
}
