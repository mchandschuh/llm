import { readFile } from 'node:fs/promises';
import { discoverAgents, resolveAgentDirectories } from '../agent-definition.js';
import { boundedMessage } from '../errors.js';
import { AGENT_SESSION_USAGE, AGENT_USAGE, EVAL_USAGE, FEEDBACK_USAGE, RUNS_CACHE_REUSE_USAGE, RUNS_EXPORT_USAGE, RUNS_PRUNE_USAGE, RUNS_SHOW_USAGE, RUNS_SUMMARY_USAGE, RUNS_USAGE, VARIANT_PROMOTE_USAGE } from './arguments.js';
import { dirname, join } from 'node:path';
import { packagePath, requestSchemaPath, responseSchemaPath } from './paths.js';

const runRecordSchemaPath = join(dirname(packagePath), 'schemas/run-record/v1/run-record.schema.json');
const runExportSchemaPath = join(dirname(packagePath), 'schemas/run-export/v1/run-export.schema.json');
const signalSchemaPath = join(dirname(packagePath), 'schemas/signal/v1/signal.schema.json');
const cacheReuseSchemaPath = join(dirname(packagePath), 'schemas/cache-reuse/v1/cache-reuse.schema.json');

export async function packageVersion(): Promise<string> {
  const packageJson = JSON.parse(await readFile(packagePath, 'utf8')) as { version: string };
  return packageJson.version;
}

export function printHelp(): number {
  console.log('Usage: llm <request.json>');
  console.log('       llm --config <request.json>');
  console.log('       llm -p <prompt> [--format=full|raw]');
  console.log('       llm -c <prompt> [--format=full|raw] [--chat-id <id>] [--print-chat-id]');
  console.log('       llm summarize --path <path> [--provider <provider>] [--model <model>] [--thinking <thinking>] [--format=full|raw]');
  console.log('       llm summarize --content <text> [--provider <provider>] [--model <model>] [--thinking <thinking>] [--format=full|raw]');
  console.log(`       ${AGENT_USAGE}`);
  console.log(`       ${FEEDBACK_USAGE}`);
  for (const line of AGENT_SESSION_USAGE) console.log(`       ${line}`);
  console.log('       llm req <request-name> [--parameters <json>] [--p-<path> <value>] [--format=full|raw] [--variant <variant>] [--debug] [--dry-run]');
  console.log('       llm req <request-name> -h|--help  # list the request parameters and how to set them');
  console.log('       llm req -h|--help  # list the available requests');
  console.log(`       ${VARIANT_PROMOTE_USAGE}  # make a variant the default and reset a split policy to fixed`);
  console.log(`       ${EVAL_USAGE}`);
  console.log(`       ${RUNS_USAGE}`);
  console.log(`       ${RUNS_SUMMARY_USAGE}`);
  console.log(`       ${RUNS_SHOW_USAGE}`);
  console.log(`       ${RUNS_PRUNE_USAGE}  # remove run records and signals older than a duration`);
  console.log(`       ${RUNS_EXPORT_USAGE}  # write runs and their signals as JSON lines`);
  console.log(`       ${RUNS_CACHE_REUSE_USAGE}  # report cache reads against input tokens`);
  console.log('       llm <prompt>  # continue the LLM_CHAT_ID session [--format=full|raw]');
  console.log('       llm --debug <request.json>');
  console.log('       llm --help');
  console.log('\nRun one provider-backed completion from a JSON request configuration.');
  console.log('Successful responses default to raw model output; use --format=full for the response envelope.');
  console.log('Errors are always emitted as JSON for both response formats.');
  console.log('The --help path loads package metadata only and does not initialize a provider.');
  console.log(`Every call, a failed one included, appends one run record (${runRecordSchemaPath}) to the run store, JSON lines under ~/.llm/runs by default; tag it with the repeatable --tag key=value.`);
  console.log(`Quality arrives after the run: llm feedback records a signal (${signalSchemaPath}) for the run ID a call returned, with a free-form dotted metric and a number; it prints the stored signal and exits 1 for an unknown run ID.`);
  console.log('llm itself records the deterministic signals llm.schema_valid (an output schema applies) and llm.parameters_valid (llm req and completeRequest) beside each run record.');
  console.log('The member budgets of config.json limit runs, tokens and reported cost over a period (maxRuns, maxTokens, maxCostUsd) and refuse a run at or over a limit before the provider is called: status budget_exceeded, error BUDGET_EXCEEDED, exit 1; maxCallCostUsd is passed to the claude CLI as --max-budget-usd.');
  console.log(`\nMinimal request (${requestSchemaPath}):`);
  console.log('{');
  console.log('  "schema": "https://schemas.handschuh.dev/llm/request/v1",');
  console.log('  "task": { "operation": "summarize", "target": "current work item" },');
  console.log('  "systemPrompt": "Return a concise plain-text summary."');
  console.log('}');
  console.log(`\nTool-capable request (${requestSchemaPath}):`);
  console.log('{');
  console.log('  "schema": "https://schemas.handschuh.dev/llm/request/v1",');
  console.log('  "task": { "operation": "inspect", "target": "current records" },');
  console.log('  "systemPrompt": "Use declared tools when needed.",');
  console.log('  "toolOptions": { "tools": [], "autoInvoke": false, "maxRounds": 3, "maxCalls": 128 }');
  console.log('}');
  console.log(`\nTool-capable responses use ${responseSchemaPath} with tool counters and results.`);
  console.log('Every response also carries the run fields: runId, provider, model, startedAt, durationMs, usage (token counts summed over every provider call) and cost (provider-reported or unknown).');
  console.log(`\nSuccessful raw-text response (${responseSchemaPath}):`);
  console.log('{');
  console.log('  "schema": "https://schemas.handschuh.dev/llm/response/v3",');
  console.log('  "status": "success",');
  console.log('  "output": {');
  console.log('    "$type": "string",');
  console.log('    "schema": null,');
  console.log('    "value": "The work item is ready for decomposition."');
  console.log('  },');
  console.log('  "failedAttempts": 0,');
  console.log('  "iterations": 1,');
  console.log('  "errors": [],');
  console.log('  "runId": "3f8f6c1e-6a52-4c53-9d5e-2a1f6d7b8c90",');
  console.log('  "provider": "claude",');
  console.log('  "model": "claude-sonnet-4-5-20250929",');
  console.log('  "startedAt": "2026-12-17T10:00:00.000Z",');
  console.log('  "durationMs": 1840,');
  console.log('  "usage": { "inputTokens": 1200, "outputTokens": 310 },');
  console.log('  "cost": { "amount": 0.0123, "currency": "USD", "source": "reported" }');
  console.log('}');
  return 0;
}

function alignedLines(entries: readonly { readonly name: string; readonly text: string }[]): string[] {
  const width = Math.max(...entries.map((entry) => entry.name.length));
  return entries.map((entry) => `  ${entry.name.padEnd(width)}  ${entry.text}`);
}

/**
 * The lines about the named agents of the configured `agentDirectories`: the available agents with their descriptions,
 * then those that cannot be used and why. A configuration that cannot be resolved is one line that says so, never a failure.
 */
async function agentListing(): Promise<string[]> {
  let directories: readonly string[];
  try {
    directories = await resolveAgentDirectories();
  } catch (error) {
    return [`No agents are available: ${boundedMessage(error instanceof Error ? error.message : 'The agent directories could not be resolved.')}`];
  }
  try {
    const { available, unavailable, duplicates } = await discoverAgents(directories);
    const lines = [directories.length === 1 ? `Agent directory: ${directories[0]}` : 'Agent directories:', ...(directories.length === 1 ? [] : directories.map((directory) => `  ${directory}`)), ''];
    lines.push(...(available.length === 0 ? ['No agents are available.'] : ['Available agents:', ...alignedLines(available.map((entry) => ({ name: entry.name, text: entry.description })))]));
    if (unavailable.length > 0) lines.push('', 'Unavailable agents (invalid definition):', ...alignedLines(unavailable.map((entry) => ({ name: entry.name, text: entry.reason }))));
    if (duplicates.length > 0) lines.push('', "Duplicate agents (ambiguous; 'llm agent --agent <name>' fails until only one directory defines the name):", ...alignedLines(duplicates.map((entry) => ({ name: entry.name, text: entry.directories.join(', ') }))));
    return lines;
  } catch (error) {
    return [`No agents are available: ${boundedMessage(error instanceof Error ? error.message : 'The agent directories could not be read.')}`];
  }
}

/** The help of `llm agent -h` and `llm agent --help`; it calls no provider, and a configuration that cannot be read only changes its agent listing. */
export async function printAgentHelp(): Promise<number> {
  console.log(`Usage: ${AGENT_USAGE}`);
  for (const line of AGENT_SESSION_USAGE) console.log(`       ${line}`);
  console.log('\nRun a bounded loop over the tools of a workspace directory. A round is one model reply, obtained by one');
  console.log('provider call, together with the tool calls the reply returns; the tool results go to the next round.');
  console.log('The loop stops at the model\'s final answer, after --max-rounds rounds, or at a failure.');
  console.log('\nOptions:');
  console.log('  --agent <name>         Run the named agent: its definition <dir>/<name>/agent.md, from a directory of agentDirectories in config.json, supplies');
  console.log('                         the tools, allowlist, round limit, system prompt, provider, model and thinking of the run. --tools, --allow-command,');
  console.log('                         --max-rounds and --system override its values; a --allow-command list replaces the definition\'s list. The run records');
  console.log('                         have the agent name as their request name. Cannot be given with --continue.');
  console.log('  --variant <variant>    With --agent: run this variant of the agent\'s agent.variants.json, whatever its policy selects. Without');
  console.log('                         it the policy selects the variant. The variant\'s values replace those of the definition, and the');
  console.log('                         options below replace what results. Cannot be given without --agent or with --continue.');
  console.log('  --workspace <dir>      Directory the tools are confined to (default: the current directory).');
  console.log('  --tools <list>         Comma-separated tools to offer: read (read_file), write (write_file), list (list_directory),');
  console.log('                         edit (edit_file), run (run_command) (default: read,list).');
  console.log('  --allow-command <exe>  An executable that run_command may start; repeat the option for each one.');
  console.log('                         The run tool requires at least one --allow-command.');
  console.log('  --system <file>        File whose content is the system prompt of every provider call.');
  console.log('  --max-rounds <n>       Most rounds to run, a positive integer (default: 20).');
  console.log('  -c                     Save the run as a new agent session (chat-session/v2) in the chat session store, under a new chat ID.');
  console.log('  --print-chat-id        With -c: print only `export LLM_CHAT_ID="<id>"` on stdout, as llm -c does; the run\'s own output goes to stderr.');
  console.log('  --continue             Continue the agent session named by LLM_CHAT_ID: the run starts from its saved history and the prompt,');
  console.log('                         reuses its stored workspace, tools and allowlist, and extends the session. --workspace, --tools,');
  console.log('                         --allow-command and --system cannot be given with --continue; -c and --continue cannot be combined.');
  console.log('  --format=full|raw      raw (default) prints the final answer; full prints the agent-run/v1 document.');
  console.log('  --debug                Write debug events to stderr.');
  console.log('\nA final answer exits 0. Reaching --max-rounds (stopReason max_rounds) or a failure (stopReason error) exits 1');
  console.log('and prints the agent-run/v1 document on stderr in both formats. A usage error exits 2.');
  console.log('\nAgent sessions: with -c or --continue every run that called the provider is saved, whatever its stop reason, with the tool calls');
  console.log('and tool results in order. --continue exits 1 with a configuration_error object when LLM_CHAT_ID is unset or names no');
  console.log('session, and when it names a chat session of llm -c; llm <prompt> in turn refuses an agent session.');
  console.log('\nAgent definitions: --agent exits 1 with a configuration_error object, before any provider call, for a name that is defined in no');
  console.log('configured directory or in more than one, a missing or invalid agentDirectories, and a definition whose front matter does not');
  console.log('satisfy schemas/agent-definition/v1/agent-definition.schema.json.');
  console.log('\nBeside agent.md, a definition may have agent.outputSchema.json, a JSON Schema the final answer must satisfy, and');
  console.log('agent.variants.json (schemas/agent-variants/v1/agent-variants.schema.json), its named variants. An invalid final');
  console.log('answer ends the run with OUTPUT_JSON_INVALID or OUTPUT_SCHEMA_VALIDATION_FAILED and is not sent back to the model.');
  console.log('A file of the two that cannot be used and a --variant the agent does not declare are a configuration_error too.\n');
  for (const line of await agentListing()) console.log(line);
  return 0;
}

/** The help of `llm runs -h` and `llm runs --help`; it reads no run store. */
export function printRunsHelp(): number {
  console.log(`Usage: ${RUNS_USAGE}`);
  console.log(`       ${RUNS_SHOW_USAGE}`);
  console.log(`       ${RUNS_PRUNE_USAGE}`);
  console.log(`       ${RUNS_EXPORT_USAGE}`);
  console.log(`       ${RUNS_CACHE_REUSE_USAGE}`);
  console.log(`       ${RUNS_SUMMARY_USAGE}`);
  console.log('\nList the runs of the configured run store, newest first, or print one run record. Both commands only read the store:');
  console.log('they never write to it, and a store root that does not exist holds no runs. Without a filter every run is listed.');
  console.log('\nOptions of llm runs (each takes its value as the next argument or after =; every one may be given once except --tag):');
  console.log('  --request <name>          Runs of the request with that name.');
  console.log('  --variant <digest-or-name>  Runs whose variant digest or variant name is that value.');
  console.log('  --model <m>               Runs of that model.');
  console.log('  --provider <p>            Runs of that provider.');
  console.log('  --status <s>              Runs with that status, for example success or provider_error.');
  console.log('  --tag key=value           Runs tagged with that pair; repeat the option to require several pairs (split at the first =).');
  console.log('  --metric <name>[<op><value>]  Runs with a signal of that metric; with an operator and a number, a signal whose value');
  console.log('                            satisfies it. Operators: = != < <= > >=, for example --metric review.score or');
  console.log("                            --metric 'review.score>=0.5' (quote values with < > or ! in a shell). A run matches when one");
  console.log('                            of its signals does; --limit applies after it. A store without signals matches no run.');
  console.log('  --parent <run-id>         The child runs of that run: the runs whose parentRunId is that run ID, for example the rounds of');
  console.log('                            an llm agent run, whose run ID the agent-run/v1 document prints. A run without a parentRunId is');
  console.log('                            never selected; the option combines with the others.');
  console.log('  --operation <id>          Runs of that operation: the runs whose operationId is that ID, the one a caller of complete,');
  console.log('                            completeRequest or runAgent gave. A run without an operationId is never selected, and');
  console.log('                            llm agent records none.');
  console.log('  --since <time>            Runs that started at or after that time.');
  console.log('  --until <time>            Runs that started at or before that time.');
  console.log('  --limit <n>               At most n runs, the newest ones; a positive integer.');
  console.log('  --format=table|jsonl      table (default) prints a header and one line per run: run ID, start time, status, request,');
  console.log('                            provider, model and duration in milliseconds, a missing value as -. jsonl prints each run');
  console.log('                            record as one JSON object per line.');
  console.log('\nTimes: an ISO 8601 date or timestamp (UTC when it has no offset), for example 2026-06-01 or 2026-06-01T10:00:00+02:00,');
  console.log('or a duration back from now: a positive integer and one unit of s, m, h, d or w, for example 24h or 7d.');
  console.log('\nllm runs summary groups the runs that its filter options select by the value of --by (request, variant, model, provider,');
  console.log('operation or tag:<key>); the runs without that value form one group. It takes the filter options of llm runs except --metric');
  console.log('and --parent, and --format=table|json (table by default).');
  console.log('\nllm runs show <run-id> prints the record with that run ID as one line of JSON and then each signal recorded for it, one');
  console.log('JSON line each, in recorded order. An ID that no record has exits 1 with a JSON error envelope on stderr (input_invalid,');
  console.log('REQUEST_INVALID).');
  console.log('Between the record and its signals it prints the records of its child runs (the runs whose parentRunId is that run ID,');
  console.log('for example the rounds of an llm agent run), oldest first, one JSON line each; a run without child runs prints none.');
  console.log('\nllm runs export also only reads the store and writes only its --output file. It takes the filter options above (not');
  console.log('--metric or --format) and --output <file>. It writes, for each run it selects, the envelope of the run record and then the');
  console.log('envelope of each of its signals, one run-export/v1 JSON object per line (kind run or kind signal), the runs newest first and');
  console.log('runs of one start time by run ID, to stdout or, with --output, to that file, replacing its content. It writes nothing when');
  console.log('no run matches. --limit keeps the first n runs of that order.');
  console.log(`The schema is ${runExportSchemaPath}. A usage error exits 2; a run store that cannot be resolved, an --output file that`);
  console.log('cannot be written, an invalid store line or unreadable signals (reported on stderr, the rest is still exported) exit 1.');
  console.log('\nExit status: 0 on success; 1 when a store line is not a valid run record (it is reported on stderr and the valid runs are');
  console.log('still listed), for an unknown run ID, or for a run store or a signal that cannot be resolved or read (JSON error envelope');
  console.log('on stderr);');
  console.log('2 for a usage error (JSON error envelope on stderr).');
  console.log('\nllm runs prune is the one command that removes data: it removes every run record whose start time and every signal whose');
  console.log('recording time lies before the cutoff, the time of the command minus a duration, keeps everything else (lines that are not');
  console.log('valid records or signals included), and prints one line, for example "Removed 2 run records and 3 signals older than');
  console.log('2026-12-10T10:00:00.000Z." Nothing is removed unless you run it.');
  console.log('  --older-than <duration>   The duration, a positive integer and one unit of s, m, h, d or w, for example 30d; the value');
  console.log('                            follows as the next argument or after =. Without it the configured runStore.retention of');
  console.log('                            config.json (a duration of the same form) is used; without either the command is a usage error.');
  console.log('  --dry-run                 Remove nothing and print "Would remove <n> run records and <m> signals older than <cutoff>."');
  console.log('                            with the counts a removal would give.');
  console.log('Exit status of llm runs prune: 0 on success; 1 for a run store that cannot be resolved or does not implement prune, or a');
  console.log('configured retention that is not a duration (JSON error envelope on stderr); 2 for a usage error, such as an invalid');
  console.log('--older-than, a repeated or unknown option, a further argument, or no duration at all (JSON error envelope on stderr).');
  console.log('\nllm runs cache-reuse reports, for each request name and variant digest, the cache reads against the input tokens of the');
  console.log('recorded runs. It only reads and changes no prompt. It takes the filter options above (not --metric, --parent or --operation), and each');
  console.log('group holds its runs, its measured runs (those that report input tokens and cache read tokens, the record of an llm agent');
  console.log('run left out), the two sums over the measured runs and cache reads per input token (- when the input tokens are 0).');
  console.log('llm does not convert the counts between providers, and the quotient can be above 1.');
  console.log('  --export <file>           Take the runs from that file, written by llm runs export, instead of the run store, which is');
  console.log('                            then neither resolved nor read.');
  console.log('  --format=table|json       table (default) prints a header and one line per group; json prints the cache-reuse/v1');
  console.log('                            document.');
  console.log(`The schema is ${cacheReuseSchemaPath}. Exit status of llm runs cache-reuse: 0 on success; 1 for a store line`);
  console.log('or an export line that cannot be used (it is reported on stderr and the report of the others is printed), or for a run');
  console.log('store or an export file that cannot be resolved or read (JSON error envelope on stderr); 2 for a usage error.');
  return 0;
}
