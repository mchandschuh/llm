import { readFile } from 'node:fs/promises';
import { AGENT_USAGE } from './arguments.js';
import { dirname, join } from 'node:path';
import { packagePath, requestSchemaPath, responseSchemaPath } from './paths.js';

const runRecordSchemaPath = join(dirname(packagePath), 'schemas/run-record/v1/run-record.schema.json');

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
  console.log('       llm req <request-name> [--parameters <json>] [--p-<path> <value>] [--format=full|raw] [--debug] [--dry-run]');
  console.log('       llm req <request-name> -h|--help  # list the request parameters and how to set them');
  console.log('       llm req -h|--help  # list the available requests');
  console.log('       llm <prompt>  # continue the LLM_CHAT_ID session [--format=full|raw]');
  console.log('       llm --debug <request.json>');
  console.log('       llm --help');
  console.log('\nRun one provider-backed completion from a JSON request configuration.');
  console.log('Successful responses default to raw model output; use --format=full for the response envelope.');
  console.log('Errors are always emitted as JSON for both response formats.');
  console.log('The --help path loads package metadata only and does not initialize a provider.');
  console.log(`Every call, a failed one included, appends one run record (${runRecordSchemaPath}) to the run store, JSON lines under ~/.llm/runs by default; tag it with the repeatable --tag key=value.`);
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
  console.log('  "schema": "https://schemas.handschuh.dev/llm/response/v2",');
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

/** The help of `llm agent -h` and `llm agent --help`; it loads nothing and calls no provider. */
export function printAgentHelp(): number {
  console.log(`Usage: ${AGENT_USAGE}`);
  console.log('\nRun a bounded loop over the tools of a workspace directory. A round is one model reply, obtained by one');
  console.log('provider call, together with the tool calls the reply returns; the tool results go to the next round.');
  console.log('The loop stops at the model\'s final answer, after --max-rounds rounds, or at a failure.');
  console.log('\nOptions:');
  console.log('  --workspace <dir>      Directory the tools are confined to (default: the current directory).');
  console.log('  --tools <list>         Comma-separated tools to offer: read (read_file), write (write_file), list (list_directory),');
  console.log('                         edit (edit_file), run (run_command) (default: read,list).');
  console.log('  --allow-command <exe>  An executable that run_command may start; repeat the option for each one.');
  console.log('                         The run tool requires at least one --allow-command.');
  console.log('  --system <file>        File whose content is the system prompt of every provider call.');
  console.log('  --max-rounds <n>       Most rounds to run, a positive integer (default: 20).');
  console.log('  --format=full|raw      raw (default) prints the final answer; full prints the agent-run/v1 document.');
  console.log('  --debug                Write debug events to stderr.');
  console.log('\nA final answer exits 0. Reaching --max-rounds (stopReason max_rounds) or a failure (stopReason error) exits 1');
  console.log('and prints the agent-run/v1 document on stderr in both formats. A usage error exits 2.');
  return 0;
}
