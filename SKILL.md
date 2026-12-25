---
name: llm
description: >-
  Use the provider-agnostic llm CLI and Node.js library for bounded,
  schema-aware language-model completions.
metadata:
  category:
    - cli
    - llm
    - nodejs
  tags:
    - llm
    - completion
    - structured-output
    - openrouter
    - claude
    - typescript
    - cli
  triggers:
    - "llm CLI"
    - "llm tool"
    - "llm library"
    - "structured completion"
    - "schema-aware completion"
    - "OpenRouter completion"
    - "claude provider"
  file_patterns:
    - "**/llm/**"
    - "**/request.schema.json"
    - "**/response.schema.json"
  intent_patterns:
    - complete
    - summarize
    - assess
    - generate
    - validate
    - invoke
  priority: 0.95
  auto_activate: true
  capabilities:
    - bounded_llm_completion
    - structured_output_validation
    - cli_invocation
    - nodejs_library_usage
    - provider_injection
  failure_modes:
    - invalid_request_schema
    - unsafe_source_path
    - missing_provider_credentials
    - provider_failure
    - invalid_model_output
  token_budget: medium
  anti_triggers:
    - "generic language-model theory without a completion task"
  activation:
    min_similarity: 0.75
    require_file_match: false
    require_intent_match: false
auto_load: true
---

# `llm` CLI and Node.js library

This skill is the short reference for agents. It describes the implementation in the repository checkout. The canonical
skill document is the repository file; the global skills-directory copy should remain a symlink to it. The repository's
`docs/` directory holds the detail behind each section.

## When to use llm

Use llm for one bounded, provider-backed completion when the result should be plain text or validated against a JSON
Schema; for a named request bundle that a repository ships; to record and compare runs; or for a bounded agent loop
over one directory. Prefer an injected provider in tests and local deterministic workflows. Do not use it as an
unrestricted shell, file-reading, or credential-storage mechanism.

Node.js `>=22` is required. A completion needs a provider: the default `claude` provider needs the Claude Code CLI,
signed in, on `PATH` (or in `LLM_CLAUDE_EXECUTABLE`); `openrouter` needs `OPENROUTER_API_KEY`.

## Commands

```text
llm <request.json>                      # run a request file
llm --config <request.json>             # the same
llm --debug <request.json>              # with diagnostics on stderr
llm -p <prompt>                         # one stateless completion
llm -c <prompt>                         # start a new persisted chat (--chat-id <id>, --print-chat-id)
llm <prompt>                            # continue the LLM_CHAT_ID chat
llm req -h|--help                       # list the available requests
llm req <request-name> -h|--help        # the parameters of one request
llm req <request-name>                  # run a named request (--parameters <json>, --p-<path> <value>, --variant <v>, --dry-run)
llm summarize --path <path>             # compatibility form of llm req summarize
llm summarize --content <text>
llm variant promote <request-name> <variant>   # make a variant the default
llm eval <request>                      # grade a request's evaluation cases (--variant, --case)
llm agent <prompt>                      # bounded tool loop over a directory
llm agent -c <prompt>                   # the same, saved as a resumable session
llm agent --continue <prompt>           # continue the LLM_CHAT_ID agent session
llm runs                                # list recorded runs, newest first
llm runs show <run-id>                  # one record, its child runs and signals
llm runs summary --by request|variant|model|provider|operation|tag:<key>
llm runs export                         # runs and signals as JSON lines (--output <file>)
llm runs cache-reuse                    # cache reads per request and variant (--export <file>, --format=table|json)
llm runs prune                          # remove old records and signals (--older-than, --dry-run)
llm feedback <run-id> --metric <name> --value <number>   # attach a quality signal
llm --help
llm --version
```

`llm --help`, `llm agent -h`, `llm runs -h` and `llm req <request-name> -h` print help. Completion commands take
`--tag key=value` (repeatable) to label the run record.

- **Chat** is one process per turn: there is no REPL or long-lived process. Every `-c` starts a new session. Hand the
  ID to the shell with `eval "$(llm -c 'Start.' --print-chat-id 2>/dev/null)"`, then `llm 'Continue.'`. `llm -p` never
  reads or writes a session. To replace the session at a chosen ID, use `llm -c --chat-id <id> <prompt>`.
- **Agent** runs offer the read and list tools unless `--tools read,write,list,edit,run` selects others. `--agent <name>`
  runs a named agent, whose definition supplies the tools when `--tools` is not given, and `--continue` keeps the
  session's tools. `run` needs an allowed command (`--allow-command <exe>` or the definition's list). `--workspace <dir>`
  confines the file tools, but an allowed command can reach any file. `--max-rounds <n>` (default 20; with `--agent`, the
  definition's) bounds the loop, and `--system <file>` replaces the system prompt.
- **Agent output schema.** A named agent may have a JSON Schema in `agent.outputSchema.json` beside its `agent.md` (an
  inline `runAgent` definition: `outputSchema`). Every provider call carries it and the final answer, which is JSON
  text, must validate. An invalid one is not sent back: the run ends with `stopReason` `error`, no output and the one
  error `OUTPUT_JSON_INVALID` or `OUTPUT_SCHEMA_VALIDATION_FAILED`, with status `output_invalid` on the last round's
  record and the run's own. A checked answer sets `schemaValid` and the signal `llm.schema_valid` on those two records.
- **Agent variants.** `agent.variants.json` beside `agent.md`
  ([`schemas/agent-variants/v1/agent-variants.schema.json`](schemas/agent-variants/v1/agent-variants.schema.json))
  declares `variants`, a `default` and a `policy`: `fixed`, or `split` with weights. A variant may replace the system
  prompt (`systemPromptFile`, a file beside `agent.md`), `tools`, `allowCommands`, `maxRounds`, `provider`, `model` and
  `thinking`. The definition applies first, then the variant, then the options of the call. `--variant <v>` (with
  `--agent`) or the `variant` option of `runAgent` wins over the policy. An unusable output schema or variants file, or
  an undeclared variant, fails the run before any provider call.
- **Agent run digests.** Every record of an agent run, with or without a named agent, carries `variant.digest`, a
  SHA-256 over the system prompt, the offered tool definitions, the allowlist, the round limit, the output schema and
  the provider, model and thinking the run used; with variants it also carries `variant.name` and `variant.selection`.
  It is not the digest of `llm req --dry-run`. `llm runs --variant <digest>` lists those records. `--continue` uses no
  output schema and no variant.
- **Named requests** are bundles found through `requestsDirectory` and `requestDirectories` in `config.json`
  (`.config` in the current directory, then `~/.llm`, then the `LLM_CONFIG` directory). Read `llm req <request-name> -h`
  before running one. A name found in two directories is an error. When you add a request to a repository's request
  directory, prefix its name with the owning repository name and a hyphen (`sdlc-work-item-expand`, not
  `work-item-expand`); leave a name unprefixed only when the request is general and tied to no repository, such as
  `summarize`. If a repository cannot use its own name, choose another unique prefix for all of its requests.

## Inputs

A request file is a closed JSON object that conforms to
[`schemas/request/v1/request.schema.json`](schemas/request/v1/request.schema.json). The minimal one:

```json
{
  "schema": "https://schemas.handschuh.dev/llm/request/v1",
  "task": "Summarize the current work item.",
  "systemPrompt": "Return a concise plain-text summary."
}
```

| Member | Meaning |
| --- | --- |
| `schema` | Required; exactly the value above. |
| `task` | Required; a non-empty string (literal text, or a permitted text file) or a JSON object. |
| `systemPrompt` | String (text or a permitted file) or `null`; omitted, it is `You are a helpful assistant.` |
| `provider`, `model` | Default `claude` with `sonnet`; `openrouter` defaults to `openai/gpt-5.6-luna`. |
| `thinking` | `minimal`, `low`, `medium`, `high` (default) or `xhigh`. |
| `outputSchema` | Inline JSON Schema; the output must be JSON that satisfies it. |
| `taskSchema` | Inline JSON Schema; `task` is checked against it before the provider call. |
| `files` | Ordered `{ name, path, type, purpose, encoding? }`; `type` is a MIME type. |
| `maxFailedAttempts`, `maxIterations` | Default 3; 0-10 failed provider calls, 1-10 roundtrips with corrections. |
| `toolOptions` | Its presence selects the tool-capable protocol. |
| `messages` | Prior conversation history. |
| `credentials` | In-memory `apiKey` or `accessToken`; never put them in committed files. |

Files resolve under the directory of the request file (for the library, `configurationRoot` or
`configurationFilePath`, otherwise the current directory). Absolute paths, `..`, symbolic links, non-regular files and
path segments named `.env`, `.env.*`, `credentials` or `secrets` are rejected. Do not work around these checks. They
cover the files a request file names (in `files`, `task` or `systemPrompt`), not file parameters or the `files` option of
`completeRequest`: an absolute path or a `.env` file given there is read and sent, so pass only what the provider may
see.
The `claude` provider does not accept image files; use `openrouter` for them.

A named request takes parameters:

```text
llm req <request-name> [--parameters <json>] [--p-<path> <value>] [--format=full|raw] [--variant <variant>] [--debug] [--dry-run]
llm summarize --path <path> [--provider <provider>] [--model <model>] [--thinking <thinking>] [--format=full|raw]
llm summarize --content <text> [--provider <provider>] [--model <model>] [--thinking <thinking>] [--format=full|raw]
```

The parameters come from `--parameters <json>` and `--p-<path> <value>` and are
validated against its `<request-name>.parameters.schema.json`; `llm req <request-name> -h` lists them. A file parameter
is set the same way, for example `llm req summarize --p-path notes.md`. On a validation error, read each entry's
`parameterPath` and `remediation`, correct the parameter and retry; library callers catch a
`ParameterValidationFailure`. A bundle may declare such a check in an `x-llm-req-parameter.validation.function`, which
is trusted code. `--dry-run` resolves a request without a provider call.

A request that sets neither limit makes one provider call. Its `maxFailedAttempts` and `maxIterations` do not change
that. A named request (`llm req`, `llm summarize`, `completeRequest`) is then not retried or corrected, and an answer
that does not satisfy the output schema is returned as a success, so validate structured output yourself.
`maxProviderRetries` (a rejected provider attempt is made again) and `maxCorrectionRounds` (an invalid answer without
tool calls is sent back), each 0-10, opt a request in: set them in its `<request-name>.defaults.json`, in the `limits`
of a variant of a request-variants/v3 file or in the `settings` of `completeRequest`, the later winning. Used-up retries
reject with `ATTEMPTS_EXHAUSTED`, used-up correction rounds with `OUTPUT_JSON_INVALID` or
`OUTPUT_SCHEMA_VALIDATION_FAILED`. A `llm req` or `llm summarize` call that fails has status `budget_exceeded` or, for
any other failure (a provider failure included), `configuration_error`; a usage error (exit 2) is `input_invalid`.

## Outputs

By default (`--format=raw`) a successful completion prints exactly the model's output on stdout (on stderr with
`--print-chat-id`). With `--format=full` it prints the response envelope. A completion that does not succeed prints the
envelope on stderr in both formats; a failure without a response, such as an unreadable request file, a usage error or a
failed named request, prints a `{status, errors}` object there instead.
The envelope conforms to [`schemas/response/v3/response.schema.json`](schemas/response/v3/response.schema.json):

```json
{
  "schema": "https://schemas.handschuh.dev/llm/response/v3",
  "status": "success",
  "output": { "$type": "string", "schema": null, "value": "..." },
  "failedAttempts": 0,
  "iterations": 1,
  "toolRounds": 0,
  "toolCalls": 0,
  "toolResults": [],
  "errors": [],
  "runId": "3f8f6c1e-6a52-4c53-9d5e-2a1f6d7b8c90",
  "provider": "claude",
  "model": "claude-sonnet-4-5-20250929",
  "startedAt": "2026-12-17T10:00:00.000Z",
  "durationMs": 1840,
  "usage": { "inputTokens": 1200, "outputTokens": 310, "cacheReadTokens": 800, "cacheWriteTokens": 0 },
  "cost": { "amount": 0.0123, "currency": "USD", "source": "reported" }
}
```

Treat `output.value` as untrusted until `status` is `success`. Use `outputSchema` when code needs structured data.
`cost` is only what the provider reports: otherwise `source` is `unknown` with `amount` and `currency` `null`.

`llm req <request-name> --dry-run` prints the resolved variant with its digest. `llm agent` prints the final answer,
or with `--format=full` an agent-run/v1 document.

## Errors

Exit statuses of the completion commands:

- `0`: help, version, or a completion with `status: "success"`.
- `1`: an unreadable or malformed request, or any other `status` (`tool_calls_pending` included).
- `2`: a usage error; a JSON error object is printed on stderr.

The other commands also use 0, 1 and 2. For `llm runs`, 1 covers an invalid line in the run store and a store that
cannot be resolved. `llm eval` exits 0 when every case ran, failing cases included, and 1 on a harness error.

A response tells what happened in `status` and `errors`; do not take a command's exit alone as proof of success.
`status` is one of:

| `status` | Meaning |
| --- | --- |
| `success` | Text or schema-valid output is available; a named request's output may not satisfy its schema. |
| `input_invalid` | The request or the task failed validation. |
| `configuration_error` | Configuration, a source file, a schema or the provider setup failed. |
| `attempts_exhausted` | Provider calls failed `maxFailedAttempts` times (once when it is 0). |
| `provider_error` | The provider broke the completion protocol, or a tool's `inputSchema` is invalid. |
| `output_invalid` | No valid output within `maxIterations`. |
| `budget_exceeded` | A budget, or the caller's used-up limit, refused the run before any provider call. |
| `cancelled` | The caller aborted the call. |
| `tool_calls_pending` | Tool calls are returned for the caller to run. |
| `unvalidated` | A reply's tool calls would exceed the round or call limit, so none of them ran; calls of earlier rounds may have run and are in `toolResults`. |
| `tool_rounds_exhausted`, `tool_invocation_error` | Also in the response contract. |

`errors` holds at most ten entries of `code`, `phase` and a sanitized `message` of at most 500 characters.

## Providers

| `provider` | Adapter | Notes |
| --- | --- | --- |
| `claude` (default) | the Claude Code CLI (`claude -p`, `--safe-mode`) | Its own sign-in; 10-minute timeout, `LLM_CLAUDE_TIMEOUT_MS`. |
| `openrouter` | OpenRouter chat completions | `OPENROUTER_API_KEY` or request credentials. |

llm cannot look up a past call of either provider, and a repeat is a new request that may be charged again.

## Records, budgets and quality

- Every completion, a failed one included, appends a run record to the run store (`~/.llm/runs` by default;
  `LLM_RUN_STORE_ROOT` or `runStore` in `config.json` moves it). Records hold digests, not content, unless a data
  policy says otherwise. `llm runs` reads them. `llm runs`, `llm runs summary` and `llm runs export` select the runs
  of one operation with `--operation <id>`, the `operationId` of a `complete`, `completeRequest` or `runAgent` call.
- The run store and the chat-session store can be replaced. A `type` that is neither built in (`jsonl`, `file`,
  `tempFile`) nor registered in the process names an adapter: `storeAdapters` in `config.json` maps it to the absolute
  path of an ES `module` that exports `createRunStore(settings)`, `createChatSessionStore(settings)` or both. Only
  `~/.llm/config.json` and the `config.json` of the `LLM_CONFIG` directory may hold it.
  A storeAdapters member in the configuration of the working directory is never read.
  That configuration can still select the type and set settings: every member of `runStore` and `chatSessionStore`
  is passed to the store. An adapter that cannot be resolved is a store that cannot be resolved
  (`CONFIGURATION_INVALID`). See `docs/run-records.md` "Store adapters".
- `budgets` in `config.json` refuse a run before the provider is called (`budget_exceeded`, `BUDGET_EXCEEDED`).
  A run that made no provider call counts as zero cost. The `remainingBudget.costUsd` sent to the provider is
  absent when a run counted toward a cost budget made a provider call and has no reported USD cost, unless the
  caller gives `costUsd`.
- `complete` and `completeRequest` take the option `remainingBudget`, the caller's limit for this call: optional
  `tokens`, `costUsd` (US dollars) and `deadline` (a `Date`). The provider request carries the smallest of it and the
  configured budgets, also without a configured budget. A used-up limit (`tokens` or `costUsd` of 0 or less, or a
  `deadline` not after now) refuses the call before the provider with a message naming the member; an invalid member
  refuses it with `REQUEST_INVALID`. It is checked once; llm does not stop a call in flight at the deadline (use
  `signal`). Chat sessions, `llm agent`, `llm eval` and the CLI take no caller limit.
- `llm feedback` attaches a signal to a run ID; `llm eval` records pass or score signals; `llm runs summary`
  compares runs.
- With a limiting budget, an unavailable store stops the run before the provider and a slow one is waited for:
  llm sets no time limit of its own on this read. Aborting the signal of the call ends the wait without a provider call.
  The call then ends `cancelled`, after the store has appended its record.

## Node.js library usage

```ts
import { complete } from '@mchandschuh/llm';

const result = await complete({
  schema: 'https://schemas.handschuh.dev/llm/request/v1',
  task: 'Return a concise status.',
  systemPrompt: 'Use plain text and do not invent facts.',
});

if (result.status === 'success') console.log(result.output?.value);
else console.error(result.errors);
```

The repository's `README.md` "Library API" section lists every root export by stability tier.
`completeRequest({ requestName, parameters, assignments, files, settings, provider })` runs a named bundle, with one
provider delegation unless the request sets an attempt limit, and returns the provider's result with the run fields
(`runId`, `provider`, `model`, `startedAt`, `durationMs`, `usage`, `cost`). `chatFactory` keeps a session in memory,
`createWorkspaceTools` gives the sandboxed file tools, and the `provider` option takes an injected `LlmProvider` (its
`complete` resolves to a `ProviderCompletionResponse`). `@mchandschuh/llm/testing` exports `createScriptedProvider` for
tests. Callers must serialize mutations of one chat session.

`resolveRunStore()` and `resolveChatSessionStore()` give the configured stores, adapters included. Appending a run
record equal to the stored one of its run ID stores nothing more, and a different record under a stored run ID rejects
with `RunRecordConflictError`. An invalid stored line is yielded as `{ invalid: { location, reason } }`, and `save` of
a chat-session store resolves no value. To check a store of your own, `@mchandschuh/llm/testing` exports
`runStoreConformance` and `chatSessionStoreConformance`, and the in-memory `createMemoryRunStore` and
`createMemoryChatSessionStore`.

A `CallObserver` receives each event of a call. The first rule that applies decides the `outcome`: `succeeded` for
status `success` or `tool_calls_pending`, or a resolved `completeRequest`; `unknown` when any attempt of the call is
`unknown`; `cancelled` for status `cancelled`; otherwise `failed`. `succeeded` does not say that every attempt was
answered, and an attempt result of `failed` alone does not say whether a request was sent.

## Agent workflow

1. Read the request and response schemas before composing a request.
2. Keep task data, system instructions, reference files and output schemas explicit and bounded.
3. Keep credentials outside committed files and inspect the sanitized response, not provider-specific exceptions or raw
   network errors.
4. For code changes in the llm checkout, run `npm run typecheck`, `npm test` and `npm run build`.
5. When the `llm` command of a checkout is missing, rerun `./scripts/install_agent_skill.mjs "$HOME/.cline/skills"`
   there and verify `command -v llm`.
