# Testing code that uses llm

The scripted provider, the store conformance suites with their in-memory stores, and the consumer fixtures of the
`@mchandschuh/llm/testing` subpath.

## Scripted provider for tests: `@mchandschuh/llm/testing`

`@mchandschuh/llm/testing` is a second package subpath (built as `dist/testing.js`) whose main
export is `createScriptedProvider`, so that a consumer can test its own code with
`complete` or `completeRequest` and no real provider. It also exports versioned
request and response fixtures (see "Consumer fixtures and schema compatibility"). The scripted provider is
a fake: it calls no provider, starts no CLI and uses no network, and it adds no
usage, cost or model of its own. It is experimental (see [Testing exports](library.md#testing-exports)).

```js
import { complete } from '@mchandschuh/llm';
import { createScriptedProvider } from '@mchandschuh/llm/testing';

// A RunStore of your own (see "The run store"), so the test writes no record under the home directory.
const runStore = { async append() {}, async read() { return undefined; }, async *iterate() {} };

const provider = createScriptedProvider([
  { content: 'first answer', usage: { inputTokens: 12, outputTokens: 3 }, cost: { amount: 0.5, currency: 'USD' }, model: 'scripted/model' },
  { content: 'second answer' },
]);

const response = await complete({
  schema: 'https://schemas.handschuh.dev/llm/request/v1',
  task: 'Say hello.',
}, { provider, runStore });

console.log(response.runId, response.output?.value, response.cost, provider.requests.length);
```

`createScriptedProvider(script)` returns an `LlmProvider`. Pass it as the
`provider` option of `complete` or `completeRequest`; the call returns an
ordinary response with a `runId`, the scripted model, usage and cost, and appends
one run record (see [Run records](run-records.md)). Pass your own `runStore` in a test, as
above, so that no record is written under the home directory.

- **Script forms.** `script` is an array of scripted responses, answered in order
  (the n-th call returns the n-th response), or a function of the request: it
  receives the `ProviderCompletionRequest` of each call and returns the response
  for that call (it may return a promise).
- **Scripted response.** All members are optional. `content` (default `null`),
  `toolCalls` (default `[]`), `decision` (default `stop`; `continue` makes `complete`
  run a tool round when the request enables tools and gives an invoker), `usage`,
  `cost` and `model`. The provider returns `content`, `toolCalls` and `decision`
  and a `report` (the provider report of [Run records](run-records.md)) that holds exactly the
  `usage`, `cost` and `model` given; a response that gives none of the three has
  no `report`.
- **Recorded requests.** The provider's readonly `requests` array holds every
  `ProviderCompletionRequest` it received, in order, appended before the script
  is consulted, so a call that the script could not answer is recorded too.
- **Exhausted script.** A call after the last response of an array script rejects
  with an `LlmFailure` with code `PROVIDER_REQUEST_FAILED` and phase `provider`,
  whose message names the position of the request; `complete` counts it as a
  failed attempt (`attempts_exhausted` once `maxFailedAttempts` is reached).

The module also exports the types `ScriptedResponse`, `ScriptFunction`,
`ProviderScript` and `ScriptedProvider`. The runnable sample
[`samples/scripted-provider.mjs`](../samples/scripted-provider.mjs) is run by
`tests/samples.test.ts`.

## Store conformance suites and in-memory stores

The same subpath checks a store of your own, an adapter's included (see
[Store adapters](run-records.md#store-adapters)), against the rules llm relies on.
`runStoreConformance(createStore)` and
`chatSessionStoreConformance(createStore)` take a function that gives a new empty
store, or a promise of one, and return a list of cases `{ name, run }`. `run()`
resolves when the store keeps the rule in `name` and rejects with an error that
says what broke. The cases use no test runner, so run them with yours:

```js
import test from 'node:test';
import { chatSessionStoreConformance, runStoreConformance } from '@mchandschuh/llm/testing';

for (const { name, run } of runStoreConformance(() => openEmptyRunStore())) test(name, run);
for (const { name, run } of chatSessionStoreConformance(() => openEmptyChatSessionStore())) test(name, run);
```

The run-store cases cover `append` with `read`, the refusal of an invalid record,
`iterate` with and without a range, the repeated and the conflicting append, and,
for a store that has them, the signal methods and `prune`. The chat-session cases
cover `save` with `load` for a chat and an agent session, `save` resolving no
value, replacement, `query` and that no `credentials` of a request are loaded.
For a store that has `saveIfUnchanged`, two further cases make two calls, one
after the other and at the same time: S6 from the same loaded session, of which
one resolves and the other rejects with the reason `changed`, and S7 with
`undefined` under one unused chat ID, with the reason `exists`. A store without
`saveIfUnchanged` passes its cases; it does not support a conditional save.

`createMemoryRunStore()`, which has every method of `RunStore`, and
`createMemoryChatSessionStore()` keep their data in the process and write no
file, for tests that need a store.

## Consumer fixtures and schema compatibility

A consumer that reads llm responses can test its adapter against every response version without a provider, a
credential or a sibling checkout: the same experimental subpath as the scripted provider also exports versioned
request and response fixtures.

```js
import { FIXTURE_SCENARIOS, FIXTURE_RESPONSE_VERSIONS, requestFixture, responseFixture } from '@mchandschuh/llm/testing';

for (const scenario of FIXTURE_SCENARIOS) {
  const request = requestFixture(scenario); // the request/v1 document that the scenario answers
  for (const version of FIXTURE_RESPONSE_VERSIONS) {
    let response;
    try {
      response = responseFixture(scenario, version);
    } catch {
      continue; // v1 cannot show `cancellation` and `tool-use`, see below
    }
    // ... run your adapter over `response`
  }
}
```

- **Exports.** `FIXTURE_SCENARIOS` and `FIXTURE_RESPONSE_VERSIONS` list the scenarios and versions below, in that
  order; `requestFixture(scenario)` returns the request document of a scenario and `responseFixture(scenario,
  version)` returns the response document of one version for it. The module also exports the types
  `FixtureScenario`, `FixtureResponseVersion` and `FixtureResponse`. The fixtures are plain data, a new copy on every
  call, so changing one changes no later call. An unknown scenario or version throws an `Error` that names it, and
  so does `responseFixture` for a scenario that v1 cannot show; it names the scenario and `v1`. The root exports none
  of these names.
- **Five scenarios.** `structured-success` (status `success`, a structured output, usage and cost reported),
  `invalid-output` (status `output_invalid`, no output, one `OUTPUT_SCHEMA_VALIDATION_FAILED` error),
  `cancellation` (status `cancelled`, no output, the error code `CANCELLED`), `tool-use` (status `success` after one
  tool round, with one tool call and one tool result) and `missing-usage-cost` (status `success`, `usage` of `{}` and a
  `cost` of `{ amount: null, currency: null, source: "unknown" }`, as when a provider reports neither).
- **Three versions.** `v3` is the current `response/v3`: it equals what `complete` returns for
  `requestFixture(scenario)` with a scripted provider, apart from `runId`, `startedAt` and `durationMs`, which the
  fixture holds as fixed values. `v2` is the same document with the `response/v2` identifier (the version of tag
  `0.5.0`). `v1` is the closed six-member shape of `schemas/response/v1/response.schema.json` at commit `15f0aad`,
  which Vector pins: the members `schema`, `status`, `output`, `failedAttempts`, `iterations` and `errors`, with no
  `cancelled` status and no tool, usage, cost or run member. It can show only three of the five scenarios,
  `structured-success`, `invalid-output` and `missing-usage-cost` (in v1 the last has neither `usage` nor `cost`).
  The file `schemas/response/v1` of this repository changed in place after `15f0aad` and also requires `toolRounds`,
  `toolCalls` and `toolResults`; the v1 fixtures do not follow that nine-member shape.
- **Request fixtures follow the current `request/v1` only.** The `cancellation` and `tool-use` requests use
  `toolOptions`, and the output schema of `structured-success` and `invalid-output` is an object, which `request/v1`
  at `15f0aad` does not have (it allowed neither `toolOptions` nor an object as `outputSchema`). Every request fixture
  has a string `systemPrompt`, a `provider` and a `model`.

### Schema versions of each package version

The table lists what each package version produces and accepts. The tag or the commit, not the `package.json`
version, identifies a package version: tag `0.3.0` has `package.json` version `1.0.0`, tags `0.3.1`, `0.4.0` and
`0.5.0` all have `0.3.1`, and the commit `15f0aad` has `0.1.0`. "Accepted" is the schema file that the package
compiles to validate its input (`src/schema.ts`); no listed version reads a response back (it validates the response
that it produces against its own response schema), so no response version is accepted.

| Package version | Commit | `package.json` version | Request produced | Request accepted | Response produced | Response accepted |
| --- | --- | --- | --- | --- | --- | --- |
| `15f0aad` (the commit Vector pins, before the first tag) | `15f0aad` | `0.1.0` | `request/v1` | `request/v1` | `response/v1` | none |
| `0.3.0` | `0985a4c` | `1.0.0` | `request/v1` | `request/v1` | `response/v1` | none |
| `0.3.1` | `51984b6` | `0.3.1` | `request/v1` | `request/v1` | `response/v1` | none |
| `0.4.0` | `ef4c4b9` | `0.3.1` | `request/v1` | `request/v1` | `response/v1` | none |
| `0.5.0` | `44c238b` | `0.3.1` | `request/v1` | `request/v1` | `response/v2` | none |
| unreleased source (the primary branch after `0.5.0`) | its tip | `0.3.1` | `request/v1` | `request/v1` | `response/v3` | none |

`schemas/` holds `request/v1`, `response/v1`, `response/v2` and `response/v3`. The unreleased row names the versions
of `REQUEST_SCHEMA` and `RESPONSE_SCHEMA` in `src/types.ts`.

`request/v1` and `response/v1` each kept their identifier while their schema file changed in place, so a document
that names `request/v1` or `response/v1` does not say which file it was made for:

- Between `15f0aad` and `0.3.0`, `response/v1` made `toolRounds`, `toolCalls` and `toolResults` required, widened the
  `status` enum (`cancelled`, `tool_calls_pending`, `tool_rounds_exhausted`, `tool_invocation_error` and
  `unvalidated` were added) and added error codes and phases. `request/v1` gained the members `messages` and
  `toolOptions`, allowed an object as well as a string for `task`, and made `taskSchema` and `outputSchema` an
  object instead of a string.
- Between `0.3.1` and `0.4.0`, `request/v1` stopped requiring `systemPrompt` and allowed `null` for it, and the
  defaults for an omitted `provider` and `model` changed (from `openrouter` and `openai/gpt-5.6-luna` to `claude`
  and the provider's default model).
- `response/v2` is a new file in `0.5.0`; `response/v3` is a new file after it. Neither replaced an earlier file.

The adapter test against both versions is [`samples/response-fixtures-adapter.mjs`](../samples/response-fixtures-adapter.mjs):
it runs an adapter that accepts only the closed six-member `response/v1` shape and an adapter that reads each version
by its `schema` over every fixture, and `tests/samples.test.ts` runs it with the other samples (after `npm run build`).
