// The agent run as a library call (WI-0071): the loop of `llm agent` over the workspace tools, for a named agent or an
// inline definition, with the caller's stores, observer and settings. `llm agent` shares the helpers of this module.
import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { AgentObserver } from './agent-events.js';
import { assertRunnableDefinition, loadAgentDefinition, resolveAgentDirectories, type AgentDefinitionTool, type InlineAgentDefinition } from './agent-definition.js';
import { chooseAgentVariant, type DeclaredAgentVariants } from './agent-variants.js';
import { runAgentSession, type AgentProviderSettings, type AgentRun } from './agent.js';
import { isOperationId } from './call-events.js';
import type { ChatSessionStore } from './chat-session-store.js';
import { boundedMessage, LlmFailure } from './errors.js';
import type { RunStore } from './run-store.js';
import { REQUEST_SCHEMA, type LlmProvider, type LlmRequest, type ToolDefinition } from './types.js';
import { createWorkspaceTools, type WorkspaceTools } from './workspace-tools.js';

export interface RunAgentOptions {
  /** The name of the definition `<dir>/<name>/agent.md` of the configured `agentDirectories`, or an inline definition. */
  readonly agent: string | InlineAgentDefinition;
  /** The task of the run. */
  readonly prompt: string;
  /** The variant of a named agent to run, in place of the one the policy of its `agent.variants.json` selects. */
  readonly variant?: string;
  /** The existing directory the workspace tools are rooted at and confined to. */
  readonly workspace: string;
  /** The tools to offer, in place of those of the definition. */
  readonly tools?: readonly AgentDefinitionTool[];
  /** The executables that run_command may start, in place of those of the definition. */
  readonly allowCommands?: readonly string[];
  /** The most rounds to run, in place of that of the definition. */
  readonly maxRounds?: number;
  /** The provider, model and thinking of every completion call; a member left out keeps that of the definition. */
  readonly settings?: AgentProviderSettings;
  /** Receives every completion call, as `CompletionOptions.provider`. */
  readonly provider?: LlmProvider;
  /** Cancels the run: passed to every completion call and every tool invocation. */
  readonly signal?: AbortSignal;
  /** Carried by every record of the run: a plain object with non-empty names and string values. */
  readonly tags?: Readonly<Record<string, string>>;
  /** Carried by every record and every event of the run. */
  readonly operationId?: string;
  /** The store every record of the run goes to; the configured run store when omitted. */
  readonly runStore?: RunStore;
  /** The store the run is saved in as a new agent session; no session is saved when omitted. */
  readonly sessionStore?: ChatSessionStore;
  /** Receives one content-free event per tool call and per round, live and in order. */
  readonly observer?: AgentObserver;
  /** Only when true does the observer also receive the messages of the run. */
  readonly transcript?: boolean;
}

export interface RunAgentResult {
  readonly run: AgentRun;
  /** The chat ID of the saved session; null when no session was saved. */
  readonly chatId: string | null;
}

/** The tool each tool name of a definition and of `--tools` selects. */
const TOOL_NAMES: Readonly<Record<AgentDefinitionTool, string>> = {
  read: 'read_file',
  write: 'write_file',
  list: 'list_directory',
  edit: 'edit_file',
  run: 'run_command',
};

/** The workspace tools of the selected names, in the order the workspace defines them. */
export function selectTools(workspace: WorkspaceTools, names: readonly AgentDefinitionTool[]): ToolDefinition[] {
  const selected = new Set(names.map((tool) => TOOL_NAMES[tool]));
  return workspace.tools.filter((tool) => selected.has(tool.name));
}

/** Creates the workspace tools of a root, or undefined when it is not an existing directory. */
export async function openWorkspaceTools(root: string, allowCommands: readonly string[]): Promise<WorkspaceTools | undefined> {
  try {
    if (!(await stat(root)).isDirectory()) return undefined;
    return createWorkspaceTools({ root, allowCommands });
  } catch {
    return undefined;
  }
}

/** The provider settings of a run: each member `given` has, otherwise that of the definition. */
export function providerSettingsOf(definition: AgentProviderSettings, given: AgentProviderSettings = {}): AgentProviderSettings {
  const provider = given.provider ?? definition.provider;
  const model = given.model ?? definition.model;
  const thinking = given.thinking ?? definition.thinking;
  return { ...(provider === undefined ? {} : { provider }), ...(model === undefined ? {} : { model }), ...(thinking === undefined ? {} : { thinking }) };
}

/** The first message of an agent run and the request every provider call of its session is built from. */
export function sessionRequest(prompt: string): LlmRequest {
  return { schema: REQUEST_SCHEMA, task: prompt, systemPrompt: null };
}

/** A new chat ID, as `llm -c` and `llm agent -c` create one. */
export function newChatId(): string {
  return `chat-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
}

/** Whether a run record can hold the value as its `tags`: a plain object with non-empty names and string values. */
function isTags(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) return false;
  return Object.entries(value).every(([name, tag]) => name !== '' && typeof tag === 'string');
}

/** Everything a run needs before its first provider call; throws when the run cannot start. */
async function prepare(options: RunAgentOptions) {
  if (typeof options.prompt !== 'string' || options.prompt === '') throw new LlmFailure('REQUEST_INVALID', 'request', 'prompt must be a non-empty string.');
  if (options.operationId !== undefined && !isOperationId(options.operationId)) throw new LlmFailure('REQUEST_INVALID', 'request', 'operationId must be a non-empty string.');
  // The run store would refuse every record of the run, and a failed append of an agent run is not reported.
  if (options.tags !== undefined && !isTags(options.tags)) throw new LlmFailure('REQUEST_INVALID', 'request', 'tags must be a plain object with non-empty names and string values.');
  if (options.variant !== undefined && typeof options.variant !== 'string') throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'variant must be the name of a variant.');
  let definition: InlineAgentDefinition;
  let requestName: string | undefined;
  let variants: DeclaredAgentVariants | undefined;
  if (typeof options.agent === 'string') {
    const loaded = await loadAgentDefinition(await resolveAgentDirectories(), options.agent);
    definition = loaded;
    requestName = options.agent;
    if (loaded.variants !== undefined) variants = { directory: dirname(loaded.path), file: loaded.variants };
  } else if (typeof options.agent === 'object' && options.agent !== null) {
    definition = options.agent;
    assertRunnableDefinition(definition);
  } else {
    throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'agent must be the name of a definition or an inline definition.');
  }
  // The definition, then the chosen variant, then the options of the call.
  const chosen = await chooseAgentVariant(variants, options.variant);
  const selected: InlineAgentDefinition = { ...definition, ...chosen?.values };
  const merged: InlineAgentDefinition = {
    systemPrompt: selected.systemPrompt,
    tools: options.tools ?? selected.tools,
    allowCommands: options.allowCommands ?? selected.allowCommands,
    maxRounds: options.maxRounds ?? selected.maxRounds,
    ...providerSettingsOf(selected, options.settings ?? {}),
    ...(definition.outputSchema === undefined ? {} : { outputSchema: definition.outputSchema }),
  };
  assertRunnableDefinition(merged);
  // An agent session stores each tool once.
  const names = [...new Set(merged.tools)];
  const allowCommands = [...merged.allowCommands];
  if (typeof options.workspace !== 'string' || options.workspace === '') throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', 'workspace must be a non-empty path.');
  const root = resolve(options.workspace);
  const workspace = await openWorkspaceTools(root, allowCommands);
  if (!workspace) throw new LlmFailure('CONFIGURATION_INVALID', 'configuration', boundedMessage(`workspace is not an existing directory: ${root}`));
  return { definition: merged, variant: chosen?.choice, requestName, workspace, session: { workspace: root, tools: names, allowCommands } };
}

/**
 * Runs one bounded agent run in the caller's process, as `llm agent` does, and resolves with its agent-run/v1 document
 * and the chat ID of the session it saved. A run that starts resolves whatever its stop reason; a run that cannot start
 * rejects with an `LlmFailure` before any provider call.
 */
export async function runAgent(options: RunAgentOptions): Promise<RunAgentResult> {
  const { definition, variant, requestName, workspace, session } = await prepare(options);
  const { run, history, reachedProvider } = await runAgentSession({
    task: options.prompt,
    history: [
      { role: 'system', content: definition.systemPrompt },
      { role: 'user', content: options.prompt },
    ],
    tools: selectTools(workspace, session.tools),
    invoker: workspace.invoker,
    maxRounds: definition.maxRounds,
    settings: providerSettingsOf(definition),
    allowCommands: session.allowCommands,
    ...(definition.outputSchema === undefined ? {} : { outputSchema: definition.outputSchema }),
    ...(variant === undefined ? {} : { variant }),
    ...(requestName === undefined ? {} : { requestName }),
    ...(options.runStore === undefined ? {} : { runStore: options.runStore }),
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.tags === undefined ? {} : { tags: options.tags }),
    ...(options.operationId === undefined ? {} : { operationId: options.operationId }),
    ...(options.observer === undefined ? {} : { observer: options.observer }),
    ...(options.transcript === undefined ? {} : { transcript: options.transcript }),
  });
  if (options.sessionStore === undefined || !reachedProvider) return { run, chatId: null };
  const chatId = newChatId();
  try {
    await options.sessionStore.save({ chatId, request: sessionRequest(options.prompt), agent: session, history });
  } catch {
    // The run has happened: its document is the caller's, and the null chat ID says that no session was saved.
    return { run, chatId: null };
  }
  return { run, chatId };
}
