import { parseCliArgumentsAsync } from './cli/arguments.js';
import { runConfigCommand } from './cli/config-command.js';
import { runPromptCommand } from './cli/prompt-command.js';
import { runChatCommand } from './cli/chat-command.js';
import { runAgentCommand } from './cli/agent-command.js';
import { runEvalCommand } from './cli/eval-command.js';
import { runFeedbackCommand } from './cli/feedback-command.js';
import { runSummarizeCommand } from './cli/summarize-command.js';
import { runRequestCommand } from './cli/request-command.js';
import { runRequestHelpCommand } from './cli/request-help.js';
import { runVariantPromoteCommand } from './cli/variant-command.js';
import { runRunsListCommand, runRunsPruneCommand, runRunsShowCommand } from './cli/runs-command.js';
import { runRunsExportCommand } from './cli/runs-export-command.js';
import { runRunsCacheReuseCommand } from './cli/runs-cache-reuse-command.js';
import { runRunsSummaryCommand } from './cli/runs-summary-command.js';
import { printAgentHelp, printHelp, printRunsHelp, packageVersion } from './cli/help.js';
import { printUsageError } from './cli/output.js';
import { boundedMessage } from './errors.js';
import { recordInvocationFailure } from './run-store.js';

export async function main(args: readonly string[] = process.argv.slice(2)): Promise<number> {
  const parsed = await parseCliArgumentsAsync(args);
  if (parsed.command === 'help') return printHelp();
  if (parsed.command === 'version') {
    console.log(await packageVersion());
    return 0;
  }
  if (parsed.command === 'req-help') return runRequestHelpCommand({ requestName: parsed.requestName });
  if (parsed.command === 'req' && parsed.configurationError !== undefined) {
    // The same configuration_error envelope that `llm req` prints for failures after parsing.
    await recordInvocationFailure({ status: 'configuration_error', errorCodes: ['CONFIGURATION_INVALID'], tags: parsed.tags, requestName: parsed.requestName });
    process.stderr.write(`${JSON.stringify({ status: 'configuration_error', errors: [{ code: 'CONFIGURATION_INVALID', phase: 'configuration', message: boundedMessage(parsed.configurationError) }] })}\n`);
    return 1;
  }
  if (parsed.command === 'agent-help') return printAgentHelp();
  if (parsed.command === 'runs-help') return printRunsHelp();
  if (parsed.exitCode !== undefined) return printUsageError(parsed.usageError);
  if (parsed.command === 'variant') return runVariantPromoteCommand({ requestName: parsed.requestName!, variant: parsed.promoteVariant! });
  if (parsed.command === 'eval') return runEvalCommand({ requestName: parsed.requestName!, variants: parsed.evalVariants, cases: parsed.evalCases });
  if (parsed.command === 'runs') return runRunsListCommand({ list: parsed.runsList! });
  if (parsed.command === 'runs-summary') return runRunsSummaryCommand({ summary: parsed.runsSummary! });
  if (parsed.command === 'runs-prune') return runRunsPruneCommand({ prune: parsed.runsPrune! });
  if (parsed.command === 'runs-export') return runRunsExportCommand({ export: parsed.runsExport! });
  if (parsed.command === 'runs-cache-reuse') return runRunsCacheReuseCommand({ cacheReuse: parsed.runsCacheReuse! });
  if (parsed.command === 'runs-show') return runRunsShowCommand({ runId: parsed.runId! });
  if (parsed.command === 'prompt') return runPromptCommand({ prompt: parsed.prompt!, debug: parsed.debug, format: parsed.format, tags: parsed.tags });
  if (parsed.command === 'chat') return runChatCommand({ prompt: parsed.prompt!, chatId: parsed.chatId, continuation: false, debug: parsed.debug, format: parsed.format, printChatId: parsed.printChatId, tags: parsed.tags });
  if (parsed.command === 'continue') return runChatCommand({ prompt: parsed.prompt!, continuation: true, debug: parsed.debug, format: parsed.format, printChatId: parsed.printChatId, tags: parsed.tags });
  if (parsed.command === 'summarize') return runSummarizeCommand({ path: parsed.summarizePath, content: parsed.summarizeContent, providerName: parsed.summarizeProvider, model: parsed.summarizeModel, thinking: parsed.summarizeThinking, debug: parsed.debug, format: parsed.format, tags: parsed.tags });
  if (parsed.command === 'agent') return runAgentCommand({ prompt: parsed.prompt!, workspace: parsed.agentWorkspace, ...(parsed.agentName === undefined ? {} : { agent: parsed.agentName }), ...(parsed.agentVariant === undefined ? {} : { variant: parsed.agentVariant }), tools: parsed.agentTools, allowCommands: parsed.agentAllowCommands, system: parsed.agentSystem, maxRounds: parsed.agentMaxRounds, debug: parsed.debug, format: parsed.format, ...(parsed.agentStartSession ? { session: 'start' as const, printChatId: parsed.printChatId } : {}), ...(parsed.agentContinue ? { session: 'continue' as const } : {}) });
  if (parsed.command === 'feedback') return runFeedbackCommand({ runId: parsed.feedbackRunId!, metric: parsed.feedbackMetric!, value: parsed.feedbackValue!, ...(parsed.feedbackSource === undefined ? {} : { source: parsed.feedbackSource }), ...(parsed.feedbackNote === undefined ? {} : { note: parsed.feedbackNote }) });
  if (parsed.command === 'req') return runRequestCommand({ requestName: parsed.requestName!, parameters: parsed.requestParameters, assignments: parsed.requestAssignments, variant: parsed.requestVariant, dryRun: parsed.dryRun, debug: parsed.debug, format: parsed.format, tags: parsed.tags });
  return runConfigCommand(parsed.requestPath!, parsed.debug, parsed.format, undefined, undefined, undefined, { tags: parsed.tags });
}
