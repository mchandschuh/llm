import type { LlmRequest } from './types.js';

/**
 * The scenarios that the consumer fixtures show, in the order of `FIXTURE_SCENARIOS`.
 *
 * - `structured-success`: a call whose provider reported usage and cost and whose output matches the output schema.
 * - `invalid-output`: a call whose output never matched the output schema (`output_invalid`).
 * - `cancellation`: a tool-capable call whose signal was aborted before the provider was called (`cancelled`).
 * - `tool-use`: an answer after one automatic tool round (`success`, one tool call, one tool result).
 * - `missing-usage-cost`: a successful raw-text call whose provider reported neither usage nor cost.
 */
export type FixtureScenario = 'structured-success' | 'invalid-output' | 'cancellation' | 'tool-use' | 'missing-usage-cost';

/** The response versions that have fixtures: `v1` is the shape at commit 15f0aad, `v2` the one of tag 0.5.0, `v3` the current one. */
export type FixtureResponseVersion = 'v1' | 'v2' | 'v3';

/** A response document of one version: plain data, a new copy on every call. */
export type FixtureResponse = Record<string, unknown>;

/** The scenarios of the fixtures, in this order. */
export const FIXTURE_SCENARIOS: readonly FixtureScenario[] = Object.freeze([
  'structured-success',
  'invalid-output',
  'cancellation',
  'tool-use',
  'missing-usage-cost',
] as const);

/** The response versions of the fixtures, in this order. */
export const FIXTURE_RESPONSE_VERSIONS: readonly FixtureResponseVersion[] = Object.freeze(['v1', 'v2', 'v3'] as const);

const REQUEST_V1 = 'https://schemas.handschuh.dev/llm/request/v1';
const RESPONSE_IDENTIFIERS: Readonly<Record<FixtureResponseVersion, string>> = {
  v1: 'https://schemas.handschuh.dev/llm/response/v1',
  v2: 'https://schemas.handschuh.dev/llm/response/v2',
  v3: 'https://schemas.handschuh.dev/llm/response/v3',
};

/** The members of response/v1 at commit 15f0aad, the shape that Vector pins. */
const V1_MEMBERS = ['schema', 'status', 'output', 'failedAttempts', 'iterations', 'errors'] as const;
/** The scenarios that the closed v1 shape can show: it has no `cancelled` status and no tool member. */
const V1_SCENARIOS: readonly FixtureScenario[] = ['structured-success', 'invalid-output', 'missing-usage-cost'];

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['decision'],
  properties: { decision: { type: 'string', enum: ['accepted', 'rejected'] } },
};

const TOOL_OPTIONS = {
  tools: [{ name: 'lookup', description: 'Look one record up.', inputSchema: JSON.stringify({ type: 'object' }) }],
  autoInvoke: true,
  maxRounds: 3,
  maxCalls: 8,
};

const REQUESTS: Readonly<Record<FixtureScenario, LlmRequest>> = {
  'structured-success': {
    schema: REQUEST_V1,
    provider: 'scripted',
    model: 'scripted/model',
    task: 'Assess the work item.',
    systemPrompt: 'Answer with the decision.',
    outputSchema: OUTPUT_SCHEMA,
  },
  'invalid-output': {
    schema: REQUEST_V1,
    provider: 'scripted',
    model: 'scripted/model',
    task: 'Assess the work item.',
    systemPrompt: 'Answer with the decision.',
    outputSchema: OUTPUT_SCHEMA,
  },
  cancellation: {
    schema: REQUEST_V1,
    provider: 'scripted',
    model: 'scripted/model',
    task: 'Look the record up, unless the caller cancels first.',
    systemPrompt: 'Use the tool.',
    toolOptions: TOOL_OPTIONS,
  },
  'tool-use': {
    schema: REQUEST_V1,
    provider: 'scripted',
    model: 'scripted/model',
    task: 'Look the record up and report.',
    systemPrompt: 'Use the tool.',
    toolOptions: TOOL_OPTIONS,
  },
  'missing-usage-cost': {
    schema: REQUEST_V1,
    provider: 'scripted',
    model: 'scripted/model',
    task: 'Say hello.',
    systemPrompt: 'Answer briefly.',
  },
};

const NO_TOOLS = { toolRounds: 0, toolCalls: 0, toolResults: [] };
const UNKNOWN_COST = { amount: null, currency: null, source: 'unknown' };

/** The run members of the current response, with fixed values so that a fixture is the same on every call. */
function run(number: number, usage: unknown, cost: unknown): Record<string, unknown> {
  return {
    runId: `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`,
    provider: 'scripted',
    model: 'scripted/model',
    startedAt: '2026-01-01T00:00:00.000Z',
    durationMs: 25,
    usage,
    cost,
  };
}

/**
 * What `complete` returns for the request of each scenario with a scripted provider, apart from the schema
 * identifier. v2 is this document and v3 is this document; v1 keeps six members of it.
 */
const CURRENT: Readonly<Record<FixtureScenario, Record<string, unknown>>> = {
  'structured-success': {
    status: 'success',
    output: { $type: 'object', schema: { name: 'inline-schema' }, value: { decision: 'accepted' } },
    failedAttempts: 0,
    iterations: 1,
    ...NO_TOOLS,
    errors: [],
    ...run(1, { inputTokens: 120, outputTokens: 18 }, { amount: 0.0021, currency: 'USD', source: 'reported' }),
  },
  'invalid-output': {
    status: 'output_invalid',
    output: null,
    failedAttempts: 0,
    iterations: 3,
    ...NO_TOOLS,
    errors: [
      {
        code: 'OUTPUT_SCHEMA_VALIDATION_FAILED',
        phase: 'output-validation',
        message: "Value does not satisfy the configured schema: / must have required property 'decision'; / must NOT have additional properties",
      },
    ],
    ...run(2, {}, UNKNOWN_COST),
  },
  cancellation: {
    status: 'cancelled',
    output: null,
    failedAttempts: 0,
    iterations: 0,
    ...NO_TOOLS,
    errors: [{ code: 'CANCELLED', phase: 'cancellation', message: 'The completion was cancelled.' }],
    ...run(3, {}, UNKNOWN_COST),
  },
  'tool-use': {
    status: 'success',
    output: { $type: 'string', schema: null, value: 'The record was found.' },
    failedAttempts: 0,
    iterations: 2,
    toolRounds: 1,
    toolCalls: 1,
    toolResults: [{ callId: 'call-1', name: 'lookup', status: 'success', value: { found: true } }],
    errors: [],
    ...run(4, {}, UNKNOWN_COST),
  },
  'missing-usage-cost': {
    status: 'success',
    output: { $type: 'string', schema: null, value: 'Hello.' },
    failedAttempts: 0,
    iterations: 1,
    ...NO_TOOLS,
    errors: [],
    ...run(5, {}, UNKNOWN_COST),
  },
};

function assertScenario(scenario: unknown): asserts scenario is FixtureScenario {
  if (!FIXTURE_SCENARIOS.includes(scenario as FixtureScenario)) {
    throw new Error(`Unknown fixture scenario ${JSON.stringify(scenario)}: expected one of ${FIXTURE_SCENARIOS.join(', ')}.`);
  }
}

/** The request/v1 document that the scenario answers: a new copy on every call. Throws an Error that names an unknown scenario. */
export function requestFixture(scenario: FixtureScenario): LlmRequest {
  assertScenario(scenario);
  return structuredClone(REQUESTS[scenario]);
}

/**
 * The response document of one version for the scenario: a new copy on every call, so that changing it
 * changes no later call. Throws an Error that names an unknown scenario or version, and one that names the
 * scenario and the version when v1 cannot show the scenario (`cancellation` and `tool-use`: the shape at commit
 * 15f0aad has no `cancelled` status and no tool member).
 *
 * `v3` is what `complete` returns for `requestFixture(scenario)` with a scripted provider (apart from `runId`,
 * `startedAt` and `durationMs`), `v2` is the same document with the response/v2 identifier, and `v1` keeps only
 * the six members of the response/v1 shape at commit 15f0aad.
 */
export function responseFixture(scenario: FixtureScenario, version: FixtureResponseVersion): FixtureResponse {
  assertScenario(scenario);
  if (!FIXTURE_RESPONSE_VERSIONS.includes(version)) {
    throw new Error(`Unknown fixture response version ${JSON.stringify(version)}: expected one of ${FIXTURE_RESPONSE_VERSIONS.join(', ')}.`);
  }
  const current = CURRENT[scenario];
  if (version === 'v1') {
    if (!V1_SCENARIOS.includes(scenario)) {
      throw new Error(`The response version v1 has no fixture for the scenario ${scenario}: the shape at commit 15f0aad has no cancelled status and no tool member.`);
    }
    const document: FixtureResponse = { schema: RESPONSE_IDENTIFIERS.v1 };
    for (const member of V1_MEMBERS) if (member !== 'schema') document[member] = current[member];
    return structuredClone(document);
  }
  return structuredClone({ schema: RESPONSE_IDENTIFIERS[version], ...current });
}
