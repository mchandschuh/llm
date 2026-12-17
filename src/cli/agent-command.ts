import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { runAgent, type AgentRun } from '../agent.js';
import type { LlmProvider, ToolDefinition } from '../types.js';
import { createWorkspaceTools } from '../workspace-tools.js';
import { AGENT_USAGE, type AgentToolName, type ResponseFormat } from './arguments.js';
import { debugSink, printUsageError, type OutputWriter } from './output.js';

export interface AgentCommandOptions {
  readonly prompt: string;
  /** The workspace directory; the current directory when omitted. */
  readonly workspace?: string;
  readonly tools: readonly AgentToolName[];
  readonly allowCommands: readonly string[];
  /** The path of the file that holds the system prompt. */
  readonly system?: string;
  readonly maxRounds?: number;
  readonly debug: boolean;
  readonly format?: ResponseFormat;
  readonly provider?: LlmProvider;
  readonly write?: OutputWriter;
  readonly writeError?: OutputWriter;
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

/** Prints the run: the answer or the document of a final answer on stdout, every other outcome as a document on stderr. */
function printRun(run: AgentRun, format: ResponseFormat, write: OutputWriter, writeError: OutputWriter): number {
  const text = JSON.stringify(run, null, 2);
  if (run.stopReason === 'final_answer') {
    write(format === 'raw' ? run.output ?? '' : `${text}\n`);
    return 0;
  }
  writeError(`${text}\n`);
  return 1;
}

/**
 * `llm agent`: runs the bounded loop over the workspace tools. The workspace and the
 * system file are checked before any provider call; an invalid one is a usage error.
 */
export async function runAgentCommand(options: AgentCommandOptions): Promise<number> {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const writeError = options.writeError ?? ((text: string) => process.stderr.write(text));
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
  let workspace;
  try {
    workspace = createWorkspaceTools({ root, allowCommands: options.allowCommands });
  } catch {
    return usage('--workspace is not an existing directory.', writeError);
  }
  const selected = new Set(options.tools.map((tool) => TOOL_NAMES[tool]));
  const tools: ToolDefinition[] = workspace.tools.filter((tool) => selected.has(tool.name));
  const run = await runAgent({
    prompt: options.prompt,
    ...(system === undefined ? {} : { systemPrompt: system }),
    tools,
    invoker: workspace.invoker,
    ...(options.maxRounds === undefined ? {} : { maxRounds: options.maxRounds }),
    provider: options.provider,
    debug: debugSink(options.debug),
  });
  return printRun(run, options.format ?? 'raw', write, writeError);
}
