import { completeRequest, resolveRequestVariant } from '../request.js';
import type { RequestParameterAssignment } from '../request-parameters.js';
import { boundedMessage, LlmFailure } from '../errors.js';
import { ParameterValidationFailure, parameterIssueMessage } from '../request-parameter-validation.js';
import type { RunStore } from '../run-store.js';
import { RESPONSE_SCHEMA, type CompleteRequestResult, type LlmResponse, type LlmProvider, type RunFields } from '../types.js';
import type { RequestSettingsOverrides } from '../types.js';
import { debugSink, printResponse, type OutputWriter } from './output.js';
import type { ResponseFormat } from './arguments.js';

export interface RequestCommandOptions {
  readonly requestName: string;
  readonly requestsDirectory?: string;
  readonly parameters?: string;
  readonly assignments?: readonly RequestParameterAssignment[];
  /** The variant to ask with (`--variant <variant>`); the bundle's default variant when absent. */
  readonly variant?: string;
  readonly debug: boolean;
  /** Print the request's variant instead of completing it. */
  readonly dryRun?: boolean;
  readonly format?: ResponseFormat;
  readonly provider?: LlmProvider;
  /** Tags for the run record of the call (`--tag key=value`). */
  readonly tags?: Readonly<Record<string, string>>;
  readonly runStore?: RunStore;
  readonly settings?: RequestSettingsOverrides;
  readonly write?: OutputWriter;
  readonly writeError?: OutputWriter;
}

/** The response/v3 envelope of one completeRequest call, with the run fields and the errors completeRequest returned. */
function responseFromProvider(result: CompleteRequestResult): LlmResponse {
  const { runId, provider, model, startedAt, durationMs, usage, cost }: RunFields = result;
  return {
    schema: RESPONSE_SCHEMA,
    status: 'success',
    output: { $type: 'string', schema: null, value: result.content ?? '' },
    failedAttempts: 0,
    iterations: 1,
    toolRounds: 0,
    toolCalls: 0,
    toolResults: [],
    errors: result.errors,
    runId,
    provider,
    model,
    startedAt,
    durationMs,
    usage,
    cost,
  };
}

export async function runRequestCommand(options: RequestCommandOptions): Promise<number> {
  const writeError = options.writeError ?? ((text: string) => process.stderr.write(`${text}\n`));
  const request = {
    requestName: options.requestName,
    requestsDirectory: options.requestsDirectory,
    parameters: options.parameters,
    assignments: options.assignments,
    settings: options.settings,
    ...(options.variant === undefined ? {} : { variant: options.variant }),
  };
  try {
    if (options.dryRun) {
      const write = options.write ?? ((text: string) => process.stdout.write(text));
      write(`${JSON.stringify(await resolveRequestVariant(request), null, 2)}\n`);
      return 0;
    }
    // completeRequest appends the run record of the call, a rejected one included, so this command never does.
    const result = await completeRequest({ ...request, debug: debugSink(options.debug), provider: options.provider, tags: options.tags, runStore: options.runStore });
    return printResponse(responseFromProvider(result), options.format ?? 'raw', result.content ?? '', options.write, writeError);
  } catch (error) {
    // A refusal by a budget is its own outcome; every other failure is reported as a configuration error.
    const status = error instanceof LlmFailure && error.code === 'BUDGET_EXCEEDED' ? 'budget_exceeded' : 'configuration_error';
    writeError(`${JSON.stringify({ status, errors: errorEntries(error) })}\n`);
    return 1;
  }
}

/** One error entry per parameter-validation issue, so users and agents see every fix; otherwise one entry. */
function errorEntries(error: unknown): readonly Record<string, string>[] {
  if (error instanceof ParameterValidationFailure) {
    return error.issues.map((issue) => ({
      code: error.code,
      phase: error.phase,
      message: parameterIssueMessage(issue),
      parameterPath: issue.path,
      ...(issue.remediation === undefined ? {} : { remediation: issue.remediation }),
    }));
  }
  const message = boundedMessage(error instanceof Error ? error.message : 'The llm req command could not be completed.');
  if (error instanceof LlmFailure && error.code === 'BUDGET_EXCEEDED') return [{ code: error.code, phase: error.phase, message }];
  return [{ code: 'CONFIGURATION_INVALID', phase: 'configuration', message }];
}