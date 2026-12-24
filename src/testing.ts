import { LlmFailure } from './errors.js';
import type {
  LlmProvider,
  ProviderCompletionDecision,
  ProviderCompletionRequest,
  ProviderCompletionResponse,
  ProviderReport,
  ReportedAmount,
  TokenUsage,
  ToolCalls,
} from './types.js';

export { FIXTURE_RESPONSE_VERSIONS, FIXTURE_SCENARIOS, requestFixture, responseFixture } from './response-fixtures.js';
export type { FixtureResponse, FixtureResponseVersion, FixtureScenario } from './response-fixtures.js';
export { createMemoryChatSessionStore, createMemoryRunStore } from './memory-stores.js';
export { chatSessionStoreConformance, runStoreConformance } from './store-conformance.js';
export type { ConformanceCase } from './store-conformance.js';

/**
 * One scripted answer of a provider. Every member is optional: `content` defaults to `null`, `toolCalls` to
 * `[]` and `decision` to `stop`. `usage`, `cost` and `model` become the provider `report` of the call, exactly as
 * given; a response that gives none of them has no `report`.
 */
export interface ScriptedResponse {
  readonly content?: string | null;
  readonly toolCalls?: ToolCalls;
  readonly decision?: ProviderCompletionDecision;
  readonly usage?: TokenUsage;
  readonly cost?: ReportedAmount;
  readonly model?: string;
}

/** A script that computes each response from the request the provider received. */
export type ScriptFunction = (request: ProviderCompletionRequest) => ScriptedResponse | Promise<ScriptedResponse>;

/** A list of responses, answered in order (the n-th call returns the n-th), or a function of the request. */
export type ProviderScript = readonly ScriptedResponse[] | ScriptFunction;

/** A provider that answers from its script and records every request it received, in order. */
export interface ScriptedProvider extends LlmProvider {
  /** Every request the provider received, in order, a call that the script could not answer included. */
  readonly requests: readonly ProviderCompletionRequest[];
}

function toProviderResponse(scripted: ScriptedResponse): ProviderCompletionResponse {
  const report: ProviderReport = {
    ...(scripted.usage === undefined ? {} : { usage: scripted.usage }),
    ...(scripted.cost === undefined ? {} : { cost: scripted.cost }),
    ...(scripted.model === undefined ? {} : { model: scripted.model }),
  };
  return {
    content: scripted.content ?? null,
    toolCalls: scripted.toolCalls ?? [],
    decision: scripted.decision ?? 'stop',
    ...(Object.keys(report).length === 0 ? {} : { report }),
  };
}

/**
 * Create an `LlmProvider` for tests that need no real provider. Pass it as the `provider` option of `complete`
 * or `completeRequest`. The provider returns exactly the values its script gives (it adds no usage, cost or
 * model) and appends every request it receives to `requests` before it answers.
 *
 * With a list, the n-th call returns the n-th response and a call after the last one rejects with an
 * `LlmFailure` (`PROVIDER_REQUEST_FAILED`, phase `provider`) that names the position of the request. With a
 * function, each call returns what the function gives for its request.
 */
export function createScriptedProvider(script: ProviderScript): ScriptedProvider {
  const requests: ProviderCompletionRequest[] = [];
  return {
    requests,
    async complete(request: ProviderCompletionRequest): Promise<ProviderCompletionResponse> {
      requests.push(request);
      if (typeof script === 'function') return toProviderResponse(await script(request));
      const scripted = script[requests.length - 1];
      if (scripted === undefined) {
        throw new LlmFailure(
          'PROVIDER_REQUEST_FAILED',
          'provider',
          `The scripted provider has no response for request ${requests.length}: its script holds ${script.length} ${script.length === 1 ? 'response' : 'responses'}.`,
        );
      }
      return toProviderResponse(scripted);
    },
  };
}
