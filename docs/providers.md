# Provider adapters

Which provider runs a completion, what it needs, and how each adapter calls it.

## Providers

Completions use the `claude` provider by default. It runs the installed Claude
Code CLI (`claude -p`) non-interactively with the `sonnet` model, using the
CLI's own sign-in. Select OpenRouter with `"provider": "openrouter"`, which
needs `OPENROUTER_API_KEY`. Set `LLM_CLAUDE_EXECUTABLE` to use a different
`claude` executable and `LLM_CLAUDE_TIMEOUT_MS` to change the 10-minute
per-completion timeout. The exact invocation, structured output, and tool
calling through the claude provider are described under
[The `claude` provider](#the-claude-provider).

`npm test` loads `tests/support/claude-guard.ts`, which points the claude
provider at a fake CLI. The suite therefore never starts the real `claude`,
even on machines where it is installed.

`npm run test:live:claude` builds the package and runs `tests/live/claude-live.mjs`
against the real `claude` CLI. It uses that CLI's sign-in and costs money, so it
is never part of `npm test`. The checks cover:

- a text completion;
- structured output with `$defs`;
- `llm summarize` through the compiled CLI;
- a chat session that uses sandboxed `read_file` and `write_file` tools across
  two tool rounds and a follow-up turn.

Each check prints one JSON line, and the command exits non-zero if any check
fails.

When the answer of an attempt is lost, the caller has to know what it can still
find out. The root export `PROVIDER_RECOVERY` (type `ProviderRecovery`) states
it for each registered provider, with the members `lookup`, `repeatSafe` and
`reason`:

| Provider | Can llm look up a past call? | Is a repeat safe? | Reason |
| --- | --- | --- | --- |
| `claude` | No | No | llm runs the claude CLI with `--no-session-persistence`, keeps no identifier of the call and has no code that looks one up. A repeat is a new request without an idempotency key, which the provider may perform and charge again. |
| `openrouter` | No | No | llm keeps no provider-side identifier of the call and has no code that looks one up. A repeat is a new request without an idempotency key, which the provider may perform and charge again. |

llm states nothing about a provider that the caller injects as an `LlmProvider`,
the scripted provider of `@mchandschuh/llm/testing` included.

## Provider and credentials

Two provider adapters are built in, selected by the request `provider` field,
by request defaults, by completion settings, or by `llm summarize --provider`:

| `provider` | Adapter | Default `model` |
| --- | --- | --- |
| `claude` (default) | `ClaudeProvider`: the Claude Code CLI | `sonnet` |
| `openrouter` | `OpenRouterProvider`: OpenRouter chat completions | `openai/gpt-5.6-luna` |

An explicit `model` always wins, for example `"model": "opus"` for claude. A
provider name that is not registered returns `configuration_error`, naming the
registered providers, unless the caller injects its own `LlmProvider`. An
injected provider always takes precedence over the registry.

### The `claude` provider

`ClaudeProvider` runs one non-interactive Claude Code process per completion:

```text
claude -p "<fixed instruction>" --output-format json --model <model> \
  --effort <thinking> --system-prompt <system prompt> --safe-mode \
  --tools "" --strict-mcp-config --disallowedTools "mcp__*" \
  --no-session-persistence [--json-schema <schema>]
```

How the invocation is put together:

- The request is written to stdin, so use the documented
  `cat request | claude -p "<instruction>"` pattern. Stdin is capped at 10 MB.
  The stdin document is the normal `llmPrompt` XML, followed by any later chat
  turns in `<conversation>`, then `<tools>`, `<toolResults>`, and
  `<responseInstructions>` for tool-capable requests.
- `--safe-mode` skips CLAUDE.md, hooks, plugins, skills, MCP servers, and auto
  memory. Project hooks in whatever directory `llm` runs from therefore never
  execute, and start-up stays fast. Authentication and model selection still
  work. `--bare` is not used because it breaks subscription logins.
- Built-in tools and MCP tools are disabled, and sessions are not saved.
- `--system-prompt` replaces the default Claude Code system prompt. It uses the
  chat or request system prompt, falling back to
  `You are a helpful assistant.`
- `thinking` maps to `--effort`, with `minimal` becoming `low`.

Credentials come from the installed CLI's own sign-in; `llm` passes none.
`LLM_CLAUDE_EXECUTABLE` overrides the executable, which otherwise is `claude`
on `PATH`. If the executable cannot be found, the completion returns a bounded
`configuration_error`.

The JSON result envelope is checked together with the exit code. A non-zero
exit, `is_error: true`, an `error_*` subtype, or invalid JSON is a bounded
`PROVIDER_REQUEST_FAILED`.

Each completion has a timeout: 10 minutes by default, changed with
`LLM_CLAUDE_TIMEOUT_MS` or the `timeoutMs` option. When the timeout expires,
cancellation fires through the `AbortSignal`, or output exceeds 32 MiB, the
process gets SIGTERM, then SIGKILL after 5 seconds.

On Windows, a bare `claude` is found through `PATHEXT` (`claude.exe`). `.cmd`
and `.bat` shims are not run, because that would need a shell; point
`LLM_CLAUDE_EXECUTABLE` at `claude.exe` instead.

Structured output uses `--json-schema`. With an `outputSchema`, the validated
`structured_output` is returned as JSON content and then validated by the
runtime as usual. A schema whose root is not an object is wrapped as
`{ value }` for the CLI and unwrapped again. A reply without `structured_output`
is a provider failure.

When a caller schema (an `outputSchema` or a tool `inputSchema`) is embedded in
a generated envelope, it moves to `#/$defs/<key>` of that envelope. Its local
`$ref`s, such as `#/$defs/item`, are rewritten so they keep resolving. A schema
with its own `$id` is embedded unchanged and resolves its refs itself.
Schemas reached only through an external `$ref` must be resolvable by Claude
Code.

Limitations: image attachments are not supported, because text stdin cannot
carry image parts; use `provider: "openrouter"` for base64 image files.

`$schema` dialect declarations are removed from every `--json-schema` the
provider sends, because the CLI rejects dialect URIs it does not bundle, such
as `https://json-schema.org/draft/2020-12/schema`. Property names and instance
data named `$schema` are kept.

To confirm the provider against the real CLI, run `npm run test:live:claude`.
It checks a text completion, structured output, `llm summarize`, and a chat
session with sandboxed `read_file`/`write_file` tools. It uses the CLI's
sign-in, costs money, and is not part of `npm test`.

### Tool calling with the `claude` provider

The Claude Code CLI only runs its own tools, so caller-defined tools travel
through the existing tool schemas and structured output:

- The task side carries the tool definitions. Each `toolOptions.tools` entry
  (`name`, `description`, `inputSchema`, as in `llm/tool-definition/v1`) is
  listed in the `<tools>` section of the stdin prompt.
- The output side carries the tool calls. `--json-schema` constrains every reply
  to a flat object, `{ decision, output?, toolCalls? }`, with `decision` either
  `"stop"` or `"continue"`. The root has no `oneOf`/`anyOf`, and the adapter
  checks the combination rules when it reads the reply. In practice a reply is
  one of two envelopes:

```json
{ "decision": "continue", "toolCalls": [{ "id": "call-1", "name": "lookup", "arguments": { "key": "a" } }] }
```

```json
{ "decision": "stop", "output": "a is 42" }
```

- Each `toolCalls` entry has the `llm/tool-call/v1` shape `{ id, name, arguments }`.
  `name` is constrained to a declared tool, and `arguments` to that tool's
  `inputSchema`, through an `anyOf` of one call schema per tool.
- A `"continue"` reply without at least one complete tool call, a call naming an
  undeclared tool, or a `"stop"` reply without `output` is a bounded error.
- `"decision": "continue"` becomes one parallel tool-call batch
  (`decision: "continue"`). The runtime invokes the tools and calls claude again
  with the assistant tool calls and the tool results replayed in
  `<conversation>`. Without message history, the results are replayed in
  `<toolResults>`.
- `"decision": "stop"` ends the loop. `output` follows the request
  `outputSchema` when one is set; otherwise it is text.

Write the request exactly as for any other provider: put the tool definitions
in `toolOptions.tools` and the final answer's shape in `outputSchema`. The
`maxRounds`, `maxCalls`, `autoInvoke`, cancellation, and `toolResults` history
semantics below are the same for both providers.

### The `openrouter` provider

The built-in `OpenRouterProvider` sends a request to OpenRouter's chat
completion endpoint. Select it with `provider: "openrouter"`. It uses, in order:

1. `request.credentials.apiKey`;
2. `request.credentials.accessToken`;
3. the `OPENROUTER_API_KEY` environment variable.

Credentials are not persisted, logged, prompted for, or returned by the
library. Prefer the environment variable for CLI use and an in-memory value for
library use. A missing credential returns a bounded configuration error rather
than prompting.

Binary reference files are not placed in the textual `llmPrompt`. Image files
normalized with `encoding: "base64"` are sent by the OpenRouter adapter as
OpenAI-compatible `image_url` content parts. For example:

```json
{
  "schema": "https://schemas.handschuh.dev/llm/request/v1",
  "provider": "openrouter",
  "model": "openai/gpt-5.6-luna",
  "task": "Describe the supplied image.",
  "systemPrompt": "Return a concise description.",
  "files": [
    {
      "name": "satellite-tile",
      "path": "imagery/tile.png",
      "type": "image/png",
      "purpose": "Satellite image to inspect"
    }
  ]
}
```

The normalized provider request includes the PNG as a base64 string and the
OpenRouter request contains a `data:image/png;base64,...` image URL. The image
must have a matching signature; a file renamed to `.png` but containing other
content is rejected.

For tool-capable completions, OpenRouter's Chat Completions response includes
the provider-specific `choices[0].finish_reason`. The adapter normalizes this
intermediate provider response to `ProviderCompletionResponse.decision`:

- `finish_reason: "tool_calls"` becomes `decision: "continue"` and requires at
  least one normalized tool-call batch;
- `finish_reason: "stop"` becomes `decision: "stop"` and must not include tool
  calls.

Missing or unsupported finish reasons, continuation without tool calls, and a
stop decision with tool calls are provider protocol errors. Automatic tool-capable
orchestration does not infer termination from an empty tool-call collection.
The decision controls the intermediate provider/tool loop; terminal callers
still receive the versioned `llm/response/v3` envelope and its `toolResults`
history.

Automatic tool-capable tool execution emits `llm.tool.batch.start`, `llm.tool.call`,
`llm.tool.result`, and `llm.tool.batch.end` through the same bounded `DebugSink`
used by request/provider/response diagnostics. Tool event payloads are
sanitized and sink failures are isolated from completion behavior.

Cancellation is cooperative: pass an `AbortSignal` through runtime completion
options. The signal is propagated to provider fetches and
`ToolInvocationContext`; cancellation stops later model/tool work, preserves
completed tool results, and returns tool-capable status `cancelled` with a bounded
`CANCELLED` diagnostic with error phase `cancellation`. If a monitor aborts from
`llm.provider.response`, the runtime checks the signal before terminal output
processing. If it aborts from `llm.tool.call`, each parallel callback checks the
signal before crossing the injected tool boundary; already-started tools may
settle, but later unstarted calls do not execute.

Cancellation lifecycle transitions use the existing `DebugSink` and occur before
the final `llm.response` event:

- `llm.cancel.observed`: cancellation was detected, with bounded `phase`,
  `iterations`, `toolRounds`, and `toolCalls` metadata.
- `llm.cancelled`: the bounded cancelled response is complete and will be
  returned to the caller.

The event sink remains diagnostic and failure-isolated. Cancellation is not
rollback or forced termination of an uncooperative tool.
