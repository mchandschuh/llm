# llm

llm is a provider-agnostic structured LLM completion CLI and Node.js library. A request names a task, a system prompt
and optionally a JSON Schema for the answer; llm runs one bounded completion through a provider, checks the answer
against the schema, retries within limits and records every run. Named request bundles, budgets, evaluation sets and a
sandboxed agent loop build on the same completion.

## Installation

You need Node.js 22 or later with npm. A release is a version tag `X.Y.Z` with a GitHub Release that holds the package
file `mchandschuh-llm-X.Y.Z.tgz` and the install script `install_llm.mjs`, and the same package published to GitHub
Packages. The release workflow has not run yet (see [`RELEASE.md`](RELEASE.md), "Not yet tried on GitHub").

**The `llm` command** (Linux and macOS). Download both files into one directory that holds no other llm package file,
then run the script. A private repository needs a GitHub sign-in to download them.

```bash
curl -LO https://github.com/mchandschuh/llm/releases/download/X.Y.Z/mchandschuh-llm-X.Y.Z.tgz
curl -LO https://github.com/mchandschuh/llm/releases/download/X.Y.Z/install_llm.mjs
node install_llm.mjs                    # installs under ~/.local; the command is ~/.local/bin/llm
node install_llm.mjs --prefix <dir>     # installs under <dir> instead
node install_llm.mjs --help
```

**The library, from the downloaded package file**, into a project's own `node_modules`, with no registry and no token:

```bash
npm install ./vendor/mchandschuh-llm-X.Y.Z.tgz
```

**The library, from GitHub Packages.** GitHub Packages asks for a sign-in to install, also for a public repository: a
GitHub personal access token (classic) with the `read:packages` scope. Put these lines in the project's `.npmrc` and
the token in an environment variable:

```ini
@mchandschuh:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}
```

```bash
GITHUB_PACKAGES_TOKEN=<your token> npm install @mchandschuh/llm
```

The package is `@mchandschuh/llm`. [`RELEASE.md`](RELEASE.md) has the rest (upgrading, removing, a private repository,
a checkout registered under the old name) and says how to release.

## Quick start

A completion needs a provider. The default, `claude`, runs the installed Claude Code CLI with that CLI's own sign-in,
so `claude` must be on your `PATH` and signed in (or `LLM_CLAUDE_EXECUTABLE` names it). The other one, `openrouter`,
needs `OPENROUTER_API_KEY`.

Ask for one completion. The answer is printed on stdout:

```bash
llm -p 'Say hello in one short sentence.'
```

Send a request file, and ask for the whole response envelope:

```bash
cat > request.json <<'JSON'
{
  "schema": "https://schemas.handschuh.dev/llm/request/v1",
  "task": "Name three primary colors.",
  "systemPrompt": "Answer in one line."
}
JSON
llm request.json --format=full
```

Start a chat and continue it, one process per turn:

```bash
eval "$(llm -c 'Start a conversation.' --print-chat-id 2>/dev/null)"
llm 'Continue using the active chat.'
```

llm also ships named requests. Point `~/.llm/config.json` at the installed request directory with an absolute path, for
example `{ "requestsDirectory": "/home/you/.local/lib/node_modules/@mchandschuh/llm/requests" }`, then:

```bash
llm req summarize --p-content 'Some text.' --dry-run    # calls no provider
llm summarize --path notes.md
```

`llm --help` lists every command.

## Agent skill installation

The repository includes an installer for the agent skill, its local JSON schemas,
and the terminal CLI registration. Clone the repository and pass the parent skills
directory (`<agent-skills>` below) as the installer's only argument; the skill is
installed in `<agent-skills>/llm/`:

```bash
git clone https://github.com/mchandschuh/llm.git
cd llm
./scripts/install_agent_skill.mjs /path/to/agent-skills
```

The installer installs the locked dependencies with `npm ci`, builds `dist/` with
`npm run build`, registers the package with `npm link` under npm's user-local
prefix (`$HOME/.local` by default), verifies the `llm` command, and then creates
two links back to the checkout containing the installer:

```text
<agent-skills>/llm/SKILL.md -> <this checkout>/SKILL.md
<agent-skills>/llm/schemas  -> <this checkout>/schemas
```

Both links are siblings under the installed `llm` directory so relative schema
references such as `./schemas/request/v1/request.schema.json` continue to work
when an agent loads the linked `SKILL.md`.

The installer is safe to rerun when the expected links already exist. Before any
npm step, and so before `npm link` changes the prefix, it refuses when the
package or command path under the prefix
(`<prefix>/lib/node_modules/@mchandschuh/llm` and `<prefix>/bin/llm`), or a link
under `<agent-skills>/llm/`, belongs to something other than this checkout:
another package (a release installed with `install_llm.mjs` included), a link to
another checkout, a link left dangling by a removed checkout, or a file or
directory of your own. It also refuses when `<agent-skills>/llm` exists and is
not a directory. The error names each such path, and a refused run changes
nothing under the prefix. To install from this checkout, move or remove those
paths and rerun.

The package was renamed from `llm` to `@mchandschuh/llm`. A checkout that was
registered with npm under the old name `llm` must be unregistered once before
the skill installer succeeds again, because the old registration still holds
`bin/llm`: the installer refuses that path when the registration is of another
checkout, and npm stops with `EEXIST` when it is of this one. Remove it (use
your npm prefix if it is not `$HOME/.local`), then run the installer:

```bash
npm uninstall --global --prefix "$HOME/.local" llm
```

This removes the registration and the command link, not the checkout.

## Reference

[`SKILL.md`](SKILL.md) is the short reference that agents load. The detail is in [`docs/`](docs):

| Subject | File |
| --- | --- |
| Request files, prompts, chat, exit statuses | [The command line](docs/cli.md) |
| Request members, file safety, the response and its statuses | [Requests and responses](docs/requests-and-responses.md) |
| `claude` and `openrouter`, credentials, tool calling, recovery | [Providers](docs/providers.md) |
| Named request bundles, parameters, request variants | [Named requests](docs/requests.md) |
| The canonical serialization behind the variant digest | [Variant digest](docs/requests.md#variant-digest-and---dry-run) |
| Run records, the run store, data policies, tags, `llm runs` | [Run records](docs/run-records.md) |
| Spending and run limits | [Budgets](docs/budgets.md) |
| Signals, `llm runs summary` and `llm runs export` | [Quality signals](docs/quality-signals.md) |
| `llm eval` and the evaluator grader | [Evaluation sets](docs/evaluation.md) |
| Observers, outcomes and cancellation | [Following a call](docs/following-a-call.md) |
| The Node.js library, injecting a provider, chat sessions | [The Node.js library](docs/library.md) |
| The scripted provider and consumer fixtures | [Testing code that uses llm](docs/testing.md) |
| Sandboxed file and command tools | [Workspace file tools](docs/workspace-tools.md) |
| `llm agent`, named agents, agent sessions | [The agent command](docs/agent.md) |
| Working on llm itself | [Developing llm](docs/development.md) |

The request-bundle contract is in [`requests/README.md`](requests/README.md), and the contracts of requests, responses
and records are the JSON Schemas under [`schemas/`](schemas).

## Library API

The package root (`import ... from '@mchandschuh/llm'`, built as `dist/index.js` and
`dist/index.d.ts`) is the library API. Every name it exports, values and types,
is in exactly one of two tiers, stable or experimental. A third tier, internal,
covers symbols that the root does not export. The separate `@mchandschuh/llm/testing`
subpath has a section of its own (see [Testing exports](#testing-exports)).

- **Stable (semver-governed):** a stable export is removed or changed
  incompatibly only in a major release. The stable promise does not cover the
  shape of an experimental type that a stable export refers to. For example, the
  stable `CompletionOptions` refers to the experimental `RunStore` and
  `CallObserver`.
- **Experimental:** may change or be removed in any release.
- **Internal:** not exported from the package entry, with no compatibility
  promise.

`tests/library-api.test.ts` pins the root export list and checks the lists below
against it, so `npm test` fails when an export is added or removed without
updating both.

### Stable exports

- Completion: `complete`, `completeRequest`
- Errors: `LlmFailure`, `ParameterValidationFailure`, `ParameterValidationIssue`,
  `LlmError`, `ErrorCode`, `ErrorPhase`
- Schema identifiers: `REQUEST_SCHEMA`, `RESPONSE_SCHEMA`,
  `TOOL_DEFINITION_SCHEMA`, `TOOL_CALL_SCHEMA`,
  `PARALLEL_TOOL_CALL_BATCH_SCHEMA`, `TOOL_CALLS_SCHEMA`, `TOOL_RESULT_SCHEMA`,
  `VARIANT_SCHEMA`
- Requests and options: `LlmRequest`, `AnyLlmRequest`, `CompletionOptions`,
  `AnyCompletionOptions`, `CompleteRequestOptions`, `RequestSettingsOverrides`,
  `Thinking`, `Credentials`, `ReferenceFile`, `FileEncoding`, `TaskValue`,
  `JsonObject`, `InlineJsonSchema`
- Messages: `LlmChatMessage`, `LlmSystemMessage`, `LlmUserMessage`,
  `LlmAssistantMessage`, `LlmToolMessage`
- Responses: `LlmResponse`, `AnyLlmResponse`, `LlmOutput`, `StructuredOutput`,
  `RawOutput`, `ToolAwareOutput`, `CompleteRequestResult`, `RunFields`,
  `ResponseStatus`, `SchemaMetadata`, `TokenUsage`, `RunCost`, `ReportedAmount`
- Tools: `ToolDefinition`, `ToolOptions`, `NormalizedToolOptions`, `ToolCall`,
  `ParallelToolCallBatch`, `ToolCalls`, `ToolResult`, `ToolInvoker`,
  `ToolInvocationContext`
- Provider contracts: `ILlmProvider`, `LlmProvider`,
  `ProviderCompletionRequest`, `ProviderCompletionResponse`,
  `ProviderCompletionDecision`, `ProviderValidationResult`,
  `ProviderValidationError`, `ProviderCompletionRequestBase`, `ProviderReport`
- Debug sink types: `DebugSink`, `DebugEvent`

The message types, `ParameterValidationIssue`, `DebugSink` and `DebugEvent` are
stable because stable types refer to them. The stable promise for `DebugSink` and
`DebugEvent` covers their shape, not which events are emitted or what data they
carry.

### Experimental exports

- Provider adapters and selection: `ClaudeProvider`, `ClaudeProviderOptions`,
  `CLAUDE_EXECUTABLE_ENV`, `OpenRouterProvider`, `createProvider`,
  `REGISTERED_PROVIDERS`, `PROVIDER_RECOVERY`, `ProviderRecovery`,
  `DEFAULT_PROVIDER`, `DEFAULT_MODELS`
- Call lifecycle events: `CALL_EVENT_SCHEMA`, `CallEvent`, `CallObserver`,
  `CallEventBase`, `AttemptResult`, `CallOutcome`
- Chat sessions: `chatFactory`, `LlmChatProvider`, `LlmChatSession`,
  `LlmChatTurn`, `ChatFactoryCreateSessionOptions`
- Chat-session stores: `ChatSessionStoreFactory`, `DEFAULT_CHAT_SESSION_ROOT`,
  `DEFAULT_CHAT_SESSION_STORE_TYPE`, `ChatSessionStore`,
  `ChatSessionStoreConfig`, `ChatSessionStoreFactoryFunction`,
  `ChatSessionTimeRange`, `ChatSessionToPersist`, `PersistedChatSession`,
  `resolveChatSessionStoreConfig`, `ChatSessionStoreConfigResolutionOptions`,
  `PersistedSession`, `PersistedAgentSession`, `AgentSessionToPersist`,
  `AgentSessionSettings`, `AgentSessionToolName`
- Variant digest: `variantDigest`, `VariantInputs`, `RequestVariant`
- Run records and run stores: `RUN_RECORD_SCHEMA`, `RUN_RECORD_V3_SCHEMA`,
  `RUN_RECORD_V5_SCHEMA`, `RunRecord`, `RunRecordV3`, `RunStore`, `RunStoreFactory`,
  `RunStoreFactoryFunction`, `RunStoreConfig`, `RunStoreTimeRange`,
  `RunStoreEntry`, `InvalidRunRecordLine`, `RunStorePruneOptions`,
  `RunStorePruneResult`, `resolveRunStoreConfig`,
  `RunStoreConfigResolutionOptions`, `RunRecordContent`, `ToolCallDetail`,
  `VariantSelectionKind`
- Data policies: `DataPolicy`, `StoreContent`
- Run listing: `selectRuns`, `parseRunTime`, `RunFilter`, `RunMetricFilter`, `RunSelection`,
  `RunMetricOperator`
- Quality signals: `SIGNAL_SCHEMA`, `Signal`, `SignalSource`, `recordSignal`,
  `RecordSignalInput`, `RecordSignalOptions`

- Run summaries: `percentile`, `rate`, `summarizeRuns`, `RUN_SUMMARY_SCHEMA`,
  `RunSummary`, `RunSummaryGroup`, `RunSummaryGrouping`, `RunSummaryMetric`,
  `RunSummaryTokenTotal`
- Workspace file tools: `createWorkspaceTools`, `WorkspaceToolsOptions`,
  `WorkspaceTools`
- Debug output: `stderrDebugSink`
- Parameter validation functions: `ParameterValidationContext`,
  `ParameterValidationFileSystem`, `ParameterValidationResult`,
  `ParameterValidationResultError`

### Testing exports

The `@mchandschuh/llm/testing` subpath (`import ... from '@mchandschuh/llm/testing'`, built as
`dist/testing.js` and `dist/testing.d.ts`) is separate from the package root. It
is not part of the stable or experimental root lists above, and every name it
exports is **experimental**: `createScriptedProvider`, and the types
`ScriptedResponse`, `ScriptFunction`, `ProviderScript` and `ScriptedProvider`; and
the fixtures `FIXTURE_SCENARIOS`, `FIXTURE_RESPONSE_VERSIONS`, `requestFixture`
and `responseFixture`, and the types `FixtureScenario`, `FixtureResponseVersion`
and `FixtureResponse`. The root does not export any of them. See
[Scripted provider for tests](docs/testing.md#scripted-provider-for-tests-mchandschuhllmtesting) and
[Consumer fixtures and schema compatibility](docs/testing.md#consumer-fixtures-and-schema-compatibility).

### Internal symbols

Neither the root nor the `@mchandschuh/llm/testing` subpath exports these. Their source
modules still export them for this repository's own code and tests.

- `normalizeRequest`, `composePrompt`, `composeRequestPrompt`,
  `composeCorrectionPrompt`, `OpenRouterHttpProjection`
- `NormalizedRequest`, `OpenRouterChatRequest`, `OpenRouterFunctionTool`,
  `OpenRouterMessage`

### Open consumption questions

How a release of the package is built and installed is in
[`RELEASE.md`](RELEASE.md). One question stays open: whether sdlc uses the
library or only the CLI is undecided (an open question in `.docs/vision.md`). It
waits for a decision by the repository owner in a follow-up work item.

## The outcome of a call

A `CallObserver` receives the events of a call, and the last one names its `outcome`; see
[Following a call](docs/following-a-call.md). The first rule that applies decides it: `succeeded` for status `success`
or `tool_calls_pending`, or a resolved `completeRequest`; `unknown` when any attempt of the call is `unknown`;
`cancelled` for status `cancelled`; otherwise `failed`. `succeeded` does not say that every attempt was answered: an
earlier lost attempt shows only in its own `attempt-ended`. An attempt result of `failed` alone does not say whether a
request was sent. At tag `0.6.0` the earlier rule applies: the last attempt decides, and `tool_calls_pending` is `failed`.

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
```

See [Developing llm](docs/development.md) for more.
