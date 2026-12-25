# Requests and responses

The members of a request file, the files a request may read, and the response that every completion returns. The
exact contracts are [`schemas/request/v1/request.schema.json`](../schemas/request/v1/request.schema.json) and
[`schemas/response/v3/response.schema.json`](../schemas/response/v3/response.schema.json).

## Request fields

- `schema` is required and must be exactly
  `https://schemas.handschuh.dev/llm/request/v1`.
- `task` may be a non-empty string or a structured JSON object. String tasks may
  name an existing permitted regular file under the configuration root; object
  tasks remain objects at the request boundary and are validated directly.
- `systemPrompt` is an optional string or `null`. If it names an existing
  permitted regular file under the configuration root, its UTF-8 contents are
  loaded; otherwise it is treated as literal text. When it is omitted, the
  system prompt is `You are a helpful assistant.`
- `provider` defaults to `claude` (see [Provider and credentials](providers.md#provider-and-credentials)).
- `model` defaults to the provider's default model: `sonnet` for `claude` and
  `openai/gpt-5.6-luna` for `openrouter`.
- `thinking` accepts `minimal`, `low`, `medium`, `high`, or `xhigh`, and defaults
  to `high`.
- `maxFailedAttempts` defaults to `3` and must be an integer from `0` through
  `10`. It counts provider invocations that fail before returning usable text.
- `maxIterations` defaults to `3` and must be an integer from `1` through `10`.
  It counts successful provider roundtrips, including correction attempts.
- `taskSchema` is an optional inline JSON Schema object. When present, the task
  value is validated directly against this schema before the provider is called.
- `outputSchema` is an optional inline JSON Schema object. When present, provider
  output must be JSON and satisfy it.
- `files` is an ordered list of `{ name, path, type, purpose, encoding? }`
  reference descriptors. `type` is always a MIME type such as `text/markdown`,
  `application/json`, or `image/png`. Every `path` must resolve to a permitted
  regular file. Text MIME types default to `encoding: "utf8"`; binary files,
  including images, default to `encoding: "base64"`.
- `credentials` may contain an in-memory `apiKey` or `accessToken`, but do not
  put credentials in committed or persistent request files.

The CLI uses the directory containing the request file as the configuration
root. Library callers should pass `configurationRoot` or
`configurationFilePath` when a request refers to local files; otherwise the
current working directory is used.

## Source safety boundary

The source resolver intentionally rejects:

- absolute paths and `..` traversal;
- path segments named `.env`, `.env.*`, `credentials`, or `secrets`;
- symbolic links in any path component;
- directories, non-regular files, unreadable files, and paths outside the
  configuration root.

Keep reference files inside the request’s permitted root. Do not work around
these checks by changing the working directory or embedding secrets in prompt
content.

## Response contract and retry behavior

The response contract is
`schemas/response/v3/response.schema.json`. Every normal completion returns:

```json
{
  "schema": "https://schemas.handschuh.dev/llm/response/v3",
  "status": "success",
  "output": {
    "$type": "string",
    "schema": null,
    "value": "..."
  },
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

response/v3 keeps every response/v2 member, which keeps every response/v1 member
and adds seven required fields that every response carries, failures and blocked
chat turns included, and adds the status `budget_exceeded`, the error code
`BUDGET_EXCEEDED` and the error phase `budget` (see [Budgets](budgets.md#budgets)). The seven fields:

- `runId`: a new unique identifier for each `complete` call, `completeRequest`
  call, and chat turn.
- `provider` and `model`: the provider of the normalized request and the model
  that ran. `model` is the model the latest provider call reported, otherwise
  the requested model. Both are `null` when the request could not be normalized
  or no provider call was made (a blocked chat turn).
- `startedAt` and `durationMs`: the RFC 3339 time at which the call started and
  the whole time of the call in milliseconds.
- `usage`: `inputTokens`, `outputTokens`, `cacheReadTokens`, and
  `cacheWriteTokens`, each summed over every provider call of the run (failed
  attempts, correction retries, and tool rounds included). A member is present
  only when at least one call reported it, so `usage` is `{}` when the provider
  reports nothing.
- `cost`: `{ "amount", "currency", "source" }`. The cost is only what the
  provider reports; there is no price table and no cost is estimated from
  tokens. `source` is `reported` with the sum of the reported amounts and their
  one currency, only when the run made a provider call and every provider call
  of the run reported a cost in that currency. Otherwise `source` is `unknown`
  with `amount` and `currency` `null`. A missing cost adds no error.

The `claude` provider reads the report from the CLI's JSON result envelope:
the counts from `usage` (`input_tokens`, `output_tokens`,
`cache_read_input_tokens`, `cache_creation_input_tokens`), the cost from
`total_cost_usd` (currency `USD`), and the model from `modelUsage` when it names
exactly one model. The `openrouter` provider reads the response's `usage` block
(`prompt_tokens`, `completion_tokens`, `prompt_tokens_details.cached_tokens`,
and `cost`, currency `USD`) and its `model`. A provider that fails after it
parsed a reply carries that reply's report on the error it throws, so a failed
attempt still counts. An injected provider reports through the optional
`report` of its `ProviderCompletionResponse` (`usage`, `cost`, `model`) and may
set a `report` property of the same shape on an error it throws. A value that is
not valid (a negative or non-integer count, a negative or non-numeric cost) is
left out and never fails the call.

`schemas/response/v1/response.schema.json` and
`schemas/response/v2/response.schema.json` stay in the repository for history;
nothing emits response/v1 or response/v2 any more.

Possible statuses are:

- `success`: usable raw text or schema-validated structured output is available.
  The output of a [named request](requests.md#dynamic-requests) is not refused
  when it does not satisfy its schema, unless the request sets
  [`maxCorrectionRounds`](requests.md#retry-and-correction).
- `input_invalid`: request shape or task-schema validation failed.
- `configuration_error`: configuration, source, schema, or adapter setup failed.
- `provider_error`: a provider broke the completion protocol (for example it
  chose to continue without a tool call). An ordinary provider failure is
  retried and ends as `attempts_exhausted` when the failed-attempt limit is
  reached.
- `output_invalid`: output was not valid JSON or did not satisfy `outputSchema`
  after the iteration limit was reached.
- `attempts_exhausted`: provider failures reached `maxFailedAttempts`.
- `budget_exceeded`: a budget, or the caller's used-up limit, refused the run before
  the provider was called (see [Budgets](budgets.md#budgets)).
- `cancelled`: the caller's `AbortSignal` aborted the call.
- `tool_calls_pending`: a tool request with `autoInvoke` off returned tool calls
  for the caller to run.
- `unvalidated`: the tool calls of a reply would exceed the round or call limit,
  so none of them ran.
- `tool_rounds_exhausted`: an `llm agent` run reached its round limit (see
  [Agent](agent.md)).
- `tool_invocation_error`: part of the response contract.

Provider failures and successful iterations are counted separately. When an
output schema is configured and a provider returns invalid output, the library
constructs a bounded correction prompt and tries again until `maxIterations`.
Errors are sanitized and bounded; at most ten are returned and each message is
limited to 500 characters.
