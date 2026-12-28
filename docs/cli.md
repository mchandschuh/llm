# The `llm` command line

Request files, one-shot prompts, persisted chat, chat-session configuration and exit statuses. Named requests are in
[Dynamic requests](requests.md), the agent loop in [Agent](agent.md), and `llm runs` in [Run records](run-records.md).

## Request files

```text
llm <request.json>
llm --config <request.json>
llm --help
llm --version
```

The request path is resolved relative to the current working directory. The
`--config` form requires exactly one path argument. A request prints its result
as [One-shot prompt and process-per-turn chat](#one-shot-prompt-and-process-per-turn-chat)
describes: by default the raw output of a successful completion on stdout, with
`--format=full` the response envelope; a completion that does not succeed prints
the envelope on stderr. Help and version exit successfully without initializing
the provider.

The minimal request is:

```json
{
  "schema": "https://schemas.handschuh.dev/llm/request/v1",
  "task": "Summarize the current work item.",
  "systemPrompt": "Return a concise plain-text summary."
}
```

The complete request contract is
[`schemas/request/v1/request.schema.json`](../schemas/request/v1/request.schema.json).
Requests are closed objects: unknown properties are rejected. The members are
described in [Requests and responses](requests-and-responses.md).

## One-shot prompt and process-per-turn chat

The CLI supports one stateless prompt mode and a locally persisted chat mode:

```text
llm -p <prompt> [--format=full|raw]
llm --prompt <prompt> [--format=full|raw]
llm -c <prompt> [--format=full|raw] [--print-chat-id]
llm -c --chat-id <id> <prompt> [--format=full|raw] [--print-chat-id]
llm <prompt> [--format=full|raw]  # continue the active LLM_CHAT_ID session
```

Successful completions use `raw` by default. `--format=raw` prints exactly the
model's completion text; `--format=full` prints the versioned response/v3
envelope (`schemas/response/v3/response.schema.json`) with status, output,
counters, errors, and the run fields: `runId`, `provider`, `model`, `startedAt`,
`durationMs`, `usage` (input, output, cache-read, and cache-write tokens summed
over every provider call of the run), and `cost` (only what the provider
reports, `reported` or `unknown`; there is no price table). Both formats print
errors as JSON, so error output is always deserializable. The legacy `--json`
selector is not supported. response/v1 and response/v2 stay in
`schemas/response/v1/` and `schemas/response/v2/` for history; nothing emits
them any more. response/v3 keeps every response/v2 member and adds the status
`budget_exceeded`, the error code `BUDGET_EXCEEDED` and the error phase
`budget` (see [Budgets](budgets.md#budgets)).

`-p/--prompt` performs exactly one completion. It never reads, writes, resumes,
or depends on chat-session state or `LLM_CHAT_ID`, so it can be interspersed
with chat commands safely.

Every `-c/--chat <prompt>` invocation starts a new chat session. Without
`--chat-id`, it generates a safe ID; with `--chat-id`, the supplied ID is only
the destination for that new session. Existing contents at that ID are not
rehydrated and are replaced after the turn. State is persisted as validated
provider-neutral JSON under the configured session-store root.

The chat CLI selects a session store from layered configuration. `config.json`
is read from `.config` in the current directory, then `~/.llm`, then the
directory named by the optional absolute `LLM_CONFIG` environment variable;
later layers override earlier layers. The relevant shape is:

```json
{
  "chatSessionStore": {
    "type": "file",
    "rootDirectory": "/var/tmp/llm/chat"
  }
}
```

The built-in `tempFile` store is the default and uses `/tmp/.llm/chat`, one
`<chat-id>.json` file for each chat. The
persistent `file` store defaults to `~/.llm/chat`. `LLM_CHAT_SESSION_STORE` and
the absolute `LLM_CHAT_SESSION_ROOT` environment variable override file
configuration. A type other than these two is a store you register in your own
process or one that an adapter provides (see
[Store adapters](run-records.md#store-adapters)), and every member of
`chatSessionStore` is passed to it as a setting.

Continuation is a separate subsequent `llm <prompt>` process. It requires the
active `LLM_CHAT_ID` and rehydrates the corresponding validated JSON session.
An executable cannot mutate its parent shell, so use the export-only handoff:

```bash
eval "$(llm -c 'Start a conversation.' --print-chat-id 2>/dev/null)"
llm 'Continue using the active chat.'
llm -p 'Perform an unrelated one-shot query.'
```

With `--print-chat-id`, stdout contains only the shell export and model output
is sent to stderr. Invalid IDs and invalid persisted state are rejected.

Each invocation accepts one prompt and exits. This feature intentionally has no
REPL, interactive chat loop, long-lived process, TTY/readline requirement,
stdin-driven message loop, slash-command exit interface, or promptless chat
start.

## Chat-session store configuration

The process-per-turn chat mode uses the configured store, the one
`resolveChatSessionStore()` gives, and has two built-in store types:

- `tempFile` (default): validated temporary JSON files under `/tmp/.llm/chat`;
- `file`: persistent validated JSON files under `~/.llm/chat` by default.

Configuration is layered from `<current-directory>/.config/config.json`,
`$HOME/.llm/config.json`, and the optional directory named by the absolute
`LLM_CONFIG` environment variable. Later layers override earlier layers. The
configuration object is:

```json
{
  "chatSessionStore": {
    "type": "file",
    "rootDirectory": "/var/tmp/llm/chat"
  }
}
```

`LLM_CHAT_SESSION_STORE` and absolute `LLM_CHAT_SESSION_ROOT` environment
variables override the layered JSON settings. Every member of `chatSessionStore`
is passed to the store as its settings. Library consumers can create a built-in
or registered store directly with
`ChatSessionStoreFactory.createChatSessionStore({ type })`, or get the configured
one, an adapter's included, with `resolveChatSessionStore()` (see
[Store adapters](run-records.md#store-adapters)). `save` of a chat-session store
resolves no value.
The public `ChatSessionStore` interface has `load`, `save`, and inclusive
time-range `query` methods, and the optional `saveIfUnchanged` (see
[Chat-session store API](library.md#chat-session-store-api)); persistence is not
exposed through module-level functions.

## Exit statuses

- `0`: help, version, or a completion with `status: "success"`.
- `1`: an unreadable/malformed request or any non-success completion status.
- `2`: invalid CLI argument shape.

Other commands, such as `llm runs` and `llm eval`, state their exit statuses
where they are described.
