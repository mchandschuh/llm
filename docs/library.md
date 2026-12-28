# The Node.js library

Using llm from Node.js. The list of every export by stability tier is the "Library API" section of
[`README.md`](../README.md#library-api).

## Node.js library usage

The public package entry point is `dist/index.js`, exposed through the package
root after `npm run build`:

```ts
import { complete } from '@mchandschuh/llm';

const result = await complete({
  schema: 'https://schemas.handschuh.dev/llm/request/v1',
  task: 'Return a concise status.',
  systemPrompt: 'Use plain text and do not invent facts.',
});

if (result.status === 'success') {
  console.log(result.output?.value);
} else {
  console.error(result.errors);
}
```

## Public exports

The [`README.md`](../README.md#library-api) "Library API" section lists every root export by stability tier:
stable (semver-governed) or experimental. The internal symbols, which the
package root does not export, are listed under [Internal symbols](#internal-symbols),
and the exports of the testing subpath under [Testing exports](#testing-exports).

The public exports also include:

- `runAgent(options)`, which runs one agent run in the caller's process, as `llm agent` does, and appends the same
  run records (see [Running an agent from a library](agent.md#running-an-agent-from-a-library)), with the
  `RunAgentOptions` and `RunAgentResult` types;
- `completeRequest({ requestName, parameters, assignments, files, settings, provider })`
  for running a named request bundle with one provider delegation, or with
  several when the request sets an [attempt limit](requests.md#retry-and-correction); it returns
  the raw provider result together with the run fields of the call (`runId`,
  `provider`, `model`, `startedAt`, `durationMs`, `usage`, and `cost`), and a
  call that fails rejects as before without them. Every call also appends a
  run record, and the result's `errors` member is empty unless that record or a
  signal could not be appended. `variant` (a variant name, see [Named requests](requests.md#dynamic-requests)) chooses a
  variant of a bundle with a variants file; the run record then carries
  `variant.name`;
- `RunStore`, `RunStoreFactory`, `resolveRunStoreConfig`, `RUN_RECORD_SCHEMA` and
  the `RunRecord` type for the run store (see [Run records](run-records.md#run-records));
- `resolveRunStore` and `resolveChatSessionStore`, which give the configured stores, adapters included (see
  [Store adapters](run-records.md#store-adapters)), and `RunRecordConflictError`, the rejection of an append of a
  different record under a stored run ID;
- `selectRuns(store, filter)`, which reads a `RunStore` and resolves to `{ runs, invalid }` (the
  records that match every member of `RunFilter`, newest first, at most `limit`, and every invalid
  line the store reported), with `parseRunTime(text, now)` for the ISO and relative times of the
  `since` and `until` members (the filter behind `llm runs`), and the `RunFilter`, `RunMetricFilter`
  and `RunSelection` types; its `operationId` member keeps the runs of one operation, and its `metric` member (`{ name, op?, value? }`) keeps the runs with a signal
  of that metric that satisfies the comparison, read with the store's `readSignals` (none for a store
  without it) before `limit` applies;
- `recordSignal`, `SIGNAL_SCHEMA` and the `Signal`, `SignalSource`, `RecordSignalInput`
  and `RecordSignalOptions` types for quality signals (see [Quality signals](quality-signals.md#quality-signals));
- `summarizeRuns(records, by, signals?)`, which returns the run-summary/v2 document of a list of run
  records grouped `by` `request`, `variant`, `model`, `provider`, `operation` or `tag:<key>`, with the per-metric
  `metrics` of the signals of their runs in every group, `percentile(values, p)` and
  `rate(count, total)`, the `RUN_SUMMARY_SCHEMA` constant and the `RunSummary`, `RunSummaryGroup`,
  `RunSummaryGrouping` and `RunSummaryMetric` types (the summary behind `llm runs summary`);
- `variantDigest(inputs)` for the digest of a request variant, with the
  `VARIANT_SCHEMA` constant and the `VariantInputs` and `RequestVariant` types;
- `resolveRequestVariantDigests({ requestName, requestsDirectory, configurationRoot, variant, settings })`
  for the variant digest of a [named request](requests.md#dynamic-requests) without its parameter values, with
  the `RequestVariantDigests` type of its result. Each option means what it means in `completeRequest`, and only
  `requestName` is required. For a request with or without a variants file it resolves to `{ digest }`, the
  `variant.digest` that the run record of a `completeRequest` call with the same options holds. For a request
  whose `split` policy draws the variant, and without `variant`, it draws nothing and resolves to
  `{ variants }`: one `{ name, digest, weight }` for every variant with a weight greater than 0, the ones the
  policy can select. It needs no parameters and runs nothing: no parameter validation function, no provider and
  no run record. A request that is not found, has an invalid variants file or is asked for an undeclared variant
  rejects with the error `completeRequest` gives for it, and a selectable variant of a split policy that cannot
  be resolved, such as one that names a missing file, rejects the whole call;
- `ClaudeProvider` (the default `claude` adapter) and `OpenRouterProvider`;
- `createProvider`, `REGISTERED_PROVIDERS`, `DEFAULT_PROVIDER`, and `DEFAULT_MODELS` for provider selection;
- `chatFactory`, which creates independent `LlmChatSession` instances with
  append-only provider-neutral history;
- `LlmProvider`, whose `complete` method takes a `ProviderCompletionRequest`
  and returns a `ProviderCompletionResponse`;
- `createWorkspaceTools`, the workspace-sandboxed file tools, with the
  `WorkspaceToolsOptions` and `WorkspaceTools` types;
- `LlmFailure`;
- `CALL_EVENT_SCHEMA` with the `CallEvent` and `CallObserver` types, `PROVIDER_RECOVERY`
  with the `ProviderRecovery` type and `RUN_RECORD_V5_SCHEMA` (see [Following a call](following-a-call.md));
- the request, response, provider, output, and configuration TypeScript types.

The separate `@mchandschuh/llm/testing` package subpath (experimental, not exported by the
root) exports `createScriptedProvider(script)`, a fake `LlmProvider` for
consumer tests. `script` is an array of scripted responses, answered in order, or
a function of the `ProviderCompletionRequest`; a response has the optional
members `content`, `toolCalls`, `decision`, `usage`, `cost` and `model`, and the
provider records every request it received in its readonly `requests` array. A
call after the last response of an array rejects with an `LlmFailure`
(`PROVIDER_REQUEST_FAILED`). Passed as the `provider` option of `complete` or
`completeRequest`, it yields ordinary responses with run IDs and recorded runs
(pass your own `runStore` in a test). See [Testing code that uses llm](testing.md)
and [`samples/scripted-provider.mjs`](../samples/scripted-provider.mjs).

The same subpath exports versioned consumer fixtures, so that a consumer can
test its adapter against every response version without a provider:
`FIXTURE_SCENARIOS` (`structured-success`, `invalid-output`, `cancellation`,
`tool-use`, `missing-usage-cost`), `FIXTURE_RESPONSE_VERSIONS` (`v1`, `v2`,
`v3`), `requestFixture(scenario)` and `responseFixture(scenario, version)`.
`v3` equals what `complete` returns, `v2` is `response/v2` of tag 0.5.0, and `v1`
is the closed six-member shape at commit 15f0aad that shows only three
scenarios. An unknown scenario or version throws.
[Consumer fixtures and schema compatibility](testing.md#consumer-fixtures-and-schema-compatibility)
has the table of the schema versions that each tag produces and accepts, and
[`samples/response-fixtures-adapter.mjs`](../samples/response-fixtures-adapter.mjs)
is the adapter test against both versions.

## Testing exports

The `@mchandschuh/llm/testing` subpath (`import ... from '@mchandschuh/llm/testing'`, built as
`dist/testing.js` and `dist/testing.d.ts`) is separate from the package root. It
is not part of the stable or experimental root lists of the
[`README.md`](../README.md#library-api) "Library API" section, and every name it
exports is **experimental**: `createScriptedProvider`, and the types
`ScriptedResponse`, `ScriptFunction`, `ProviderScript` and `ScriptedProvider`; and
the fixtures `FIXTURE_SCENARIOS`, `FIXTURE_RESPONSE_VERSIONS`, `requestFixture`
and `responseFixture`, and the types `FixtureScenario`, `FixtureResponseVersion`
and `FixtureResponse`; and the store suites `runStoreConformance` and
`chatSessionStoreConformance`, the stores `createMemoryRunStore` and
`createMemoryChatSessionStore`, and the type `ConformanceCase`. The root does not
export any of them. See
[Scripted provider for tests](testing.md#scripted-provider-for-tests-mchandschuhllmtesting),
[Store conformance suites and in-memory stores](testing.md#store-conformance-suites-and-in-memory-stores) and
[Consumer fixtures and schema compatibility](testing.md#consumer-fixtures-and-schema-compatibility).

## Internal symbols

Neither the root nor the `@mchandschuh/llm/testing` subpath exports these. Their source
modules still export them for this repository's own code and tests.

- `normalizeRequest`, `composePrompt`, `composeRequestPrompt`,
  `composeCorrectionPrompt`, `OpenRouterHttpProjection`
- `NormalizedRequest`, `OpenRouterChatRequest`, `OpenRouterFunctionTool`,
  `OpenRouterMessage`

## Open consumption questions

How a release of the package is built and installed is in
[`RELEASE.md`](../RELEASE.md). One question stays open: whether sdlc uses the
library or only the CLI is undecided (an open question in `.docs/vision.md`). It
waits for a decision by the repository owner in a follow-up work item.

## Injecting a provider

Any object that implements `LlmProvider` can take the place of a built-in adapter: pass it as the `provider`
option of `complete`, `completeRequest` or `chatFactory.createSession`. It is the preferred seam for unit tests and
local adapters. Do not instantiate network providers in tests unless an integration test explicitly requires that
evidence. The contract, as `src/types.ts` declares it:

```ts
interface LlmProvider {
  validate?(request: Pick<ProviderCompletionRequest, 'provider' | 'credentials'>): ProviderValidationResult | Promise<ProviderValidationResult>;
  complete(request: ProviderCompletionRequest): Promise<ProviderCompletionResponse>;
}
```

- `complete` receives the normalized request (provider, model, thinking, system prompt, the composed `llmPrompt`,
  task, schemas, message history, files, credentials and abort signal, and for a tool request `toolOptions` and
  `toolResults`) and resolves to a `ProviderCompletionResponse`: `content` (the text of the reply, or `null`),
  `toolCalls` (batches of tool calls, `[]` for none), `decision` (`"continue"` to have the tool calls run, `"stop"`
  for a final answer) and an optional `report` of `usage`, `cost` and `model`.
- `validate` is optional. When a provider has it, it is called before the provider is used. A result with
  `success: false` makes `complete` and chat turns return status `configuration_error` with the result's `errors`,
  and makes `completeRequest` reject with `CONFIGURATION_INVALID` and the message of the first error.

A provider for a test, which answers without a network call:

```ts
import { complete } from '@mchandschuh/llm';
import type { LlmProvider, ProviderCompletionResponse } from '@mchandschuh/llm';

const provider: LlmProvider = {
  async complete(): Promise<ProviderCompletionResponse> {
    return { content: JSON.stringify({ ok: true }), toolCalls: [], decision: 'stop' };
  },
};

const result = await complete(
  {
    schema: 'https://schemas.handschuh.dev/llm/request/v1',
    task: { operation: 'test' },
    systemPrompt: 'Return the requested result.',
    outputSchema: {
      $id: 'https://example.test/output',
      type: 'object',
      required: ['ok'],
      additionalProperties: false,
      properties: { ok: { type: 'boolean' } },
    },
  },
  { provider },
);

console.log(result.status, result.output?.value);
```

`complete` itself returns the `llm/response/v3` envelope described in
[Requests and responses](requests-and-responses.md#response-contract-and-retry-behavior), whatever the provider.

## Chat-session store API

The package exposes the session-store boundary through `ChatSessionStoreFactory`
and `resolveChatSessionStore`; module-level persistence functions are
intentionally not exported:

```js
import { ChatSessionStoreFactory } from '@mchandschuh/llm';

const store = ChatSessionStoreFactory.createChatSessionStore({
  type: 'file',
  rootDirectory: '/var/tmp/llm/chat',
});

const session = await store.load('chat-1');
const ids = await store.query({ from: new Date('2026-01-01T00:00:00Z') });
```

`ChatSessionStore` provides `load`, `save`, and `query` operations. `save`
keeps the session under its chat ID, replacing an earlier one, and resolves no
value. `query` accepts inclusive `from` and `to` `Date` bounds and returns sorted
chat IDs. Custom implementations can be registered by name with
`ChatSessionStoreFactory.register(type, factory)`, or named in configuration as
an adapter (see [Store adapters](run-records.md#store-adapters)).
`createChatSessionStore` knows the built-in and registered types only;
`resolveChatSessionStore(options)` gives the configured store, an adapter's
included.

`load` returns a chat session (`schema` chat-session/v1) or an agent session of
`llm agent -c` (`schema` chat-session/v2, with an `agent` member holding the
workspace, tools and allowlist); tell them apart by `schema`. `save` writes the
kind of the session it is given, and `query` lists both.

### Conditional save

`save` always replaces what is stored, so of two callers that load one session
and each save a turn, one turn is lost. `saveIfUnchanged(session, loaded)`
takes the same `session` as `save`, and as `loaded` what `load` resolved for its
chat ID. It stores the session only while the stored one is still that document:
every member is compared, not only `updatedAt`. With `undefined`, which `load`
resolves for an unused chat ID, it creates the session only while the chat ID is
unused. Otherwise it rejects with a `ChatSessionConflictError`, which holds the
`chatId` and the `reason` (`changed` or `exists`), and leaves the stored session
as it is. Pass `loaded` unchanged, and build the new history beside it:

```js
import { ChatSessionConflictError, ChatSessionStoreFactory } from '@mchandschuh/llm';

const store = ChatSessionStoreFactory.createChatSessionStore({ type: 'file' });

async function addTurn(chatId, request, turn) {
  for (;;) {
    const loaded = await store.load(chatId);
    const history = [...(loaded?.history ?? []), ...turn];
    try {
      await store.saveIfUnchanged({ chatId, request, history }, loaded);
      return;
    } catch (error) {
      if (!(error instanceof ChatSessionConflictError)) throw error;
      // Another writer saved first: load again and build on its history.
    }
  }
}
```

For an agent session, pass its `agent` member too. The `file`, `tempFile` and
in-memory stores have the method. The two file-backed stores keep the condition
against every other save of that chat ID, `save` included, between processes of
one host that share the root directory and all use a release with this method;
nothing is established for a network file system or between hosts. While it
saves, such a store keeps a temporary file in its root directory. A save that
meets a writer in its way waits and tries again, usually briefly: `save` waits
for a conditional save, not for another `save`. A temporary file in the way that
stays for about five seconds, because its writer is paused or the process ID of
an ended one is in use again, is removed; a writer that is still running then
starts over. A later save of the same chat ID removes what a writer whose
process has ended left behind.

The method is optional. A store without `saveIfUnchanged` does not support a
conditional save. `llm -c` and `llm agent -c` save without a condition.

## Session-scoped chat

The package also exposes `chatFactory.createSession(...)` for one independent,
append-only conversation:

```js
import { chatFactory } from '@mchandschuh/llm';

const session = chatFactory.createSession({
  request: {
    schema: 'https://schemas.handschuh.dev/llm/request/v1',
    task: { operation: 'chat' },
    systemPrompt: 'Answer briefly.',
  },
});

const turn = await session.sendUserMessage('Hello.');
console.log(turn.response.status, session.history);
```

`LlmChatSession` owns its initial task context and ordered system, user,
assistant, and tool history. A later provider request receives the complete
history, including assistant tool calls before their matching tool results.
`task` and `taskSchema` remain separate from `messages`.

Callers must serialize mutations and turn submissions for one session. The
session deliberately does not add a mutex, queue, or automatic concurrency
control; a concurrent mutation throws an error. Set
`userMessageInterruptsToolRound: true` to obtain an isolated response-only
interrupt while a tool remains pending. The default `false` returns a blocked
turn without mutating canonical history.

History accumulates for the lifetime of the session. Persistence, checkpointing,
restore, compaction, truncation, and memory retrieval are explicit non-goals of
this boundary. The provider remains stateless and tools are injected by the
caller, which keeps samples and tests provider-free.

Provider projection details are documented in
`schemas/request/v1/request.schema.md`; the generated prompt XML contract is in
`schemas/prompt/v1/llm-prompt.xsd`.

Provider-free executable session examples are available under `samples/`:

- `chat-conversation.mjs` — ordinary back-and-forth with retained history;
- `chat-interruptible-tool-round.mjs` — isolated user response during pending work;
- `chat-blocked-tool-round.mjs` — default blocked user-message behavior during a
  bounded approximately three-second tool.

## Chat-session interruption policy

`chatFactory.createSession` accepts a request, injected provider/tool boundary,
session `AbortSignal`, compatible `DebugSink`, and
`userMessageInterruptsToolRound` (default `false`). Each session keeps task and
taskSchema separate from its ordered `messages` history and replays complete
assistant/tool rounds to the provider.

Callers must serialize mutations and turns submitted to one session. The session
does not provide a mutex, queue, persistence layer, checkpoint/restore flow,
compaction, truncation, or memory retrieval. Direct mutation during an active
turn throws. With the default interruption policy, a user message submitted
while tools run is returned as a blocked turn without history mutation. With
`userMessageInterruptsToolRound: true`, the user receives a response-only
isolated branch while the canonical tool round continues; that branch is not
inserted into canonical history.

See [`schemas/request/v1/request.schema.md`](../schemas/request/v1/request.schema.md)
and the three `samples/chat-*.mjs` programs for provider-free executable examples.
