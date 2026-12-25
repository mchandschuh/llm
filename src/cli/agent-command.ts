import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { loadAgentDefinition, resolveAgentDirectories, type AgentDefinition } from '../agent-definition.js';
import { chooseAgentVariant, type ChosenAgentVariant } from '../agent-variants.js';
import { DEFAULT_AGENT_SYSTEM_PROMPT, runAgentSession, type AgentProviderSettings, type AgentRun } from '../agent.js';
import { ChatSessionStoreFactory, createChatSessionStoreFor, isAgentSession, resolveChatSessionStore, type AgentSessionSettings, type ChatSessionStore, type ChatSessionStoreConfig } from '../chat-session-store.js';
import { boundedMessage } from '../errors.js';
import { composePrompt } from '../prompt.js';
import { newChatId, openWorkspaceTools, providerSettingsOf, selectTools, sessionRequest } from '../run-agent.js';
import type { RunStore } from '../run-store.js';
import type { LlmChatMessage, LlmProvider, LlmRequest, ToolDefinition } from '../types.js';
import { AGENT_USAGE, type AgentToolName, type ResponseFormat } from './arguments.js';
import { configurationErrorLine } from './chat-command.js';
import { debugSink, printUsageError, type OutputWriter } from './output.js';

export interface AgentCommandOptions {
  readonly prompt: string;
  /** The name of the definition `<dir>/<name>/agent.md` of `agentDirectories` that supplies the options not given; not used with `session: 'continue'`. */
  readonly agent?: string;
  /** The variant of `agent` to run, in place of the one the policy of its variants file selects. */
  readonly variant?: string;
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

async function openStore(options: AgentCommandOptions): Promise<ChatSessionStore> {
  if (options.sessionStore !== undefined) return options.sessionStore;
  return options.sessionStoreConfig === undefined ? resolveChatSessionStore() : createChatSessionStoreFor(options.sessionStoreConfig);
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
 * For an agent with variants, `variant` or the policy of its file selects one, whose values replace those of the
 * definition before the options given are applied.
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
  let outputSchema: AgentDefinition['outputSchema'];
  let chosen: ChosenAgentVariant | undefined;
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
    const workspace = await openWorkspaceTools(persisted.agent.workspace, persisted.agent.allowCommands);
    if (!workspace) return configurationError(`The workspace of the agent session ${chatId} is not an existing directory: ${persisted.agent.workspace}.`, writeError);
    request = persisted.request;
    settings = persisted.agent;
    tools = selectTools(workspace, settings.tools);
    invoker = workspace.invoker;
    history = [...persisted.history, { role: 'user', content: composePrompt({ task: options.prompt, files: [] }) }];
  } else {
    let definition: AgentDefinition | undefined;
    try {
      const loaded = options.agent === undefined ? undefined : await loadAgentDefinition(await resolveAgentDirectories(), options.agent);
      chosen = await chooseAgentVariant(loaded?.variants === undefined ? undefined : { directory: dirname(loaded.path), file: loaded.variants }, options.variant);
      // The chosen variant replaces values of the definition; the options given replace what results.
      definition = loaded === undefined ? undefined : { ...loaded, ...chosen?.values };
    } catch (error) {
      return configurationError(error instanceof Error ? error.message : 'The agent definition could not be loaded.', writeError);
    }
    outputSchema = definition?.outputSchema;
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
      providerSettings = providerSettingsOf(definition);
    }
    const workspace = await openWorkspaceTools(root, allowCommands);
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
    allowCommands: settings.allowCommands,
    ...(outputSchema === undefined ? {} : { outputSchema }),
    ...(chosen === undefined ? {} : { variant: chosen.choice }),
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
