# The agent command

`llm agent` runs a model over the [workspace file tools](workspace-tools.md) in a bounded loop.

## Agent: a bounded tool loop over a workspace

```text
llm agent <prompt> [--agent <name>] [--variant <variant>] [--workspace <dir>] [--tools read,write,list,edit,run] [--allow-command <exe>]... [--system <file>] [--max-rounds <n>] [--format=full|raw]
llm agent -c <prompt> [--print-chat-id] [the options of llm agent]
llm agent --continue <prompt> [--max-rounds <n>] [--format=full|raw]
```

`llm agent` runs a model over the [workspace file tools](workspace-tools.md)
in a loop. The prompt is the task. A round is one model reply, obtained by one
completion call (which retries a failed provider call as every completion does),
together with the tool calls the reply returns; the tool results go to the next
round. The model is offered exactly the selected tools and nothing else.

| Option | Meaning |
| --- | --- |
| `--agent <name>` | Run the [named agent](#named-agents) `<name>`: its definition supplies the options below that are not given. May be given once; cannot be given with `--continue`. |
| `--variant <variant>` | With `--agent`: run this [variant](#variants) of the agent, whatever its policy selects. May be given once; needs `--agent` and cannot be given with `--continue`. |
| `--workspace <dir>` | The directory the tools are confined to. Default: the current directory. It must be an existing directory. |
| `--tools <list>` | Comma-separated `read` (`read_file`), `write` (`write_file`), `list` (`list_directory`), `edit` (`edit_file`) and `run` (`run_command`). Default: `read,list`, so a run is read-only unless you select more. |
| `--allow-command <exe>` | An executable that `run_command` may start; repeat the option for each one. `run` requires at least one, and without `run` the option has no effect. |
| `--system <file>` | The content of the file is the system prompt of every provider call. Without it a short built-in agent prompt is used. |
| `--max-rounds <n>` | The most rounds to run, a positive integer. Default: 20. |
| `--format=full\|raw` | `raw` (default) prints the final answer; `full` prints the agent-run/v1 document. |

A missing prompt, an unknown tool name, a `--max-rounds` that is not a positive
integer, a `run` without `--allow-command`, a `--workspace` that is not an
existing directory, a `--system` file that cannot be read and a `--variant`
without `--agent` or with `--continue` are usage errors: exit status 2, a JSON
error object on stderr, and no provider call.

The loop stops in one of three ways, reported as `stopReason` of the
agent-run/v1 document:

| `stopReason` | When | Exit status | Output |
| --- | --- | --- | --- |
| `final_answer` | The model gave its final answer. | 0 | The answer on stdout with `--format=raw`; the document on stdout with `--format=full`. |
| `max_rounds` | `--max-rounds` rounds were made without a final answer. The tool calls of the last round are performed first. | 1 | The document on stderr, in both formats. |
| `error` | A failure ended the run, such as a provider call that failed on every attempt, a model reply the tools were not offered for, or a final answer that does not satisfy the [output schema](#output-schema). | 1 | The document on stderr, in both formats. |

The agent-run/v1 document (`schemas/agent-run/v1/agent-run.schema.json`, a
closed schema) has seven members: `schema`, `runId` (a new string for every
run), `stopReason`, `rounds` (the model replies received), `toolCalls` (the tool
calls passed to the workspace tools, rejected ones included), `output` (the
final answer, otherwise null) and `errors` (`{ code, message }` entries of a
failure, otherwise empty).

A tool call that the tools reject, such as a path outside the workspace or a
command that is not allowed, does not end the run: the model receives it as an
error tool result in the next round. A library caller of the exported
[`runAgent`](#running-an-agent-from-a-library) can cancel a run with `signal`,
which is passed to every completion call and to the context of every tool
invocation; the CLI takes no option that cancels a run.
Without `-c` or `--continue`, an agent run
reads and writes no chat session and prints no chat ID. Every run appends records to
the run store (see "Child runs of an agent run"). `llm agent -h` prints the options.

#### Child runs of an agent run

`llm agent` records itself in the configured run store (the store `llm runs` reads; see
[The run store](run-records.md#the-run-store)). Each provider round, a round whose completion call failed included,
appends exactly one **child record** of
[`schemas/run-record/v4/run-record.schema.json`](../schemas/run-record/v4/run-record.schema.json)
(run-record/v2 plus `toolCallDetails`), and the run then appends one record of its own,
a [`run-record/v5`](../schemas/run-record/v5/run-record.schema.json) document with
`aggregatesChildRuns` `true`:

- The child record has `parentRunId`, the `runId` of the agent run (the one the
  agent-run/v1 document prints), and the `runId` of the round's completion call. Its
  `usage`, `cost`, `stopReason`, `status` and other members are those of that call, except
  that `startedAt` is the start of the call and `durationMs` runs to the end of the
  round's last tool call (to the end of the call when the round made no tool call).
  The round's completion call appends no record of its own, so a round leaves one record.
- `toolCallDetails` holds one entry for each tool call the round passed to the workspace
  tools, in the order they were performed: the tool `name`, `argumentsDigest` (the
  lowercase hexadecimal SHA-256 of the canonical serialization of the call's arguments),
  `outcome` (`ok` or `error`) and `durationMs`; `toolCalls` is the number of entries. An
  entry holds no tool arguments, no tool result and no file content, so a record never
  stores what the agent read or wrote.
- The record of the agent run itself has the printed `runId`, no `parentRunId`, and is
  appended after its rounds. Its `usage` sums each token count over the round records and
  its `cost` is `reported` with the sum of the rounds' amounts only when every round
  reported a cost in one currency, otherwise `unknown`; `status` is `success`,
  `tool_rounds_exhausted` (`max_rounds`) or the status of the failure, `toolCalls` is the
  document's `toolCalls`, `schemaValid` is that of the last round record, and `startedAt` and `durationMs` cover
  the whole run. Every record of the run, the rounds included, carries [`variant`](#the-variant-digest).
  Budgets count it as a run and leave its tokens and cost out, which the round records add.
- `llm runs show <agent-run-id>` prints the agent record and then its round records, and
  `llm runs --parent <agent-run-id>` lists the rounds. A run store that cannot be resolved
  or that rejects an append changes nothing about the run: its output, its document and
  its exit status stay as they are, and the failure is not reported. The records of other
  calls are not changed by this.

### Named agents

`llm agent --agent <name> <prompt>` runs an agent whose definition lives in the
consumer's own repository instead of on the command line. A definition is the
file `<dir>/<name>/agent.md` in one of the directories that `agentDirectories`
lists in the layered `config.json` (`.config` in the current directory, then
`~/.llm`, then the directory named by `LLM_CONFIG`; the file `requestDirectories`
is read from, see [Dynamic requests](requests.md#dynamic-requests)):

```json
{ "agentDirectories": ["/home/me/src/github/sdlc/.llm/agents"] }
```

`agentDirectories` is an array of absolute directory paths without `..`; every
entry must be an existing directory, and entries that resolve to the same real
directory count once. A relative entry, a missing `agentDirectories` and an
array that is empty fail as the request directories do.

`agent.md` is YAML front matter, between a first line `---` and a closing `---`
line, followed by the system prompt:

```markdown
---
description: Reviews a change and reports what is wrong with it.
tools: [read, list, run]
allowCommands:
  - git
maxRounds: 15
model: claude-sonnet-4-5-20250929
thinking: medium
---
You review the change in the workspace. Run `git diff` and read the files it names.
Give your findings as a list when you are done.
```

| Member | Meaning |
| --- | --- |
| `description` (required) | A non-empty string; `llm agent -h` lists it beside the name. |
| `tools` (required) | The tools offered: a list of `read`, `write`, `list`, `edit` and `run`, as `--tools` takes them. |
| `allowCommands` (required) | The executables `run_command` may start, as `--allow-command` gives them; at least one when `tools` includes `run`, otherwise `[]`. |
| `maxRounds` (required) | The round limit, a positive integer, as `--max-rounds` gives it. |
| `provider`, `model` (optional) | Non-empty strings: the provider and the model of every provider call. A run without them uses what a run without `--agent` uses. A `provider` that no adapter is registered for fails the run with an error that names it, before any call of the provider. |
| `thinking` (optional) | `minimal`, `low`, `medium`, `high` or `xhigh`: the thinking of every provider call. |

No other member is allowed. The text after the closing `---` line, with
leading and trailing whitespace removed, is the system prompt of every provider
call. The front matter is described by the closed schema
`schemas/agent-definition/v1/agent-definition.schema.json`
(`https://schemas.handschuh.dev/llm/agent-definition/v1`), published with the
package's `schemas/`. llm reads the YAML subset that the members need: plain,
`'single-quoted'` and `"double-quoted"` strings, integers, `#` comments, and
lists of strings in block (`- item`) or flow (`[a, b]`) form; a value that
contains `: ` must be quoted, and block scalars (`|`, `>`), nested mappings and
anything else it cannot read make the definition invalid.

The definition supplies the options of the run: `tools`, `allowCommands`,
`maxRounds`, the system prompt, and `provider`, `model` and `thinking`. The
command-line options `--tools`, `--allow-command`, `--max-rounds` and `--system`
override the definition's values: the value given is used in its place, and the
`--allow-command` options given replace the definition's whole `allowCommands`
list, they are not merged with it. `--workspace` and `--format` are not
definition members. `--tools` with `run` and no allowlist from either source is
a usage error (exit 2).

Every run record that a named agent run appends to the run store has the agent
name as its `requestName`, so `llm runs --request <name>` lists the runs of one
agent; a run without `--agent` appends records without a `requestName`.

A definition that cannot be used is a `configuration_error`, printed on stderr
as the JSON object `llm req` prints, with exit status 1 and no provider call: a
name defined in more than one directory (the message names every directory that
defines it), a name defined in none, a missing, malformed or relative
`agentDirectories`, an invalid definition (no front matter, or front matter
that cannot be read or does not satisfy the schema; the message names the file),
an unusable `agent.outputSchema.json` or `agent.variants.json`, and a
`--variant` the agent does not declare.

`llm agent -h` documents `--agent` and lists the available agents, one line each
with the name and the `description`, in name order. An agent whose name is in
more than one directory, or whose definition is invalid, is not listed as
available: the help lists them separately, without a description. Whatever the
state of the configuration, the help prints the usage and exits 0, with a line
that says why no agents are listed.

`--agent` also works with `-c`, which saves the session as it does for any run,
but not with `--continue`, which is a usage error: a continued session uses the
workspace, tools and allowlist it stored and the provider settings of a run
without `--agent`, uses no output schema and no variant, and its run records
have no `requestName` and a `variant` with the `digest` alone.

### Output schema

A definition may have the file `agent.outputSchema.json` beside `agent.md`, a JSON Schema; an inline definition of
`runAgent` takes the same object as `outputSchema`. Every provider call of the run carries it, and the final answer is
validated against it. A valid answer ends the run as `final_answer`, and the `output` is its text, which is JSON. An
answer that does not satisfy the schema is not sent back to the model: `stopReason` is `error`, `output` is null and
`errors` holds one entry, `OUTPUT_JSON_INVALID` when the answer does not parse as JSON and
`OUTPUT_SCHEMA_VALIDATION_FAILED` when it parses and does not satisfy the schema. The completion call that returned it
adds nothing to `rounds`. The record of that round and the record of the run then have `status` `output_invalid` and
that code in `errorCodes`. A checked answer sets `schemaValid` on those two records, and each of them is followed by its
signal `llm.schema_valid` (see [Quality signals](quality-signals.md)). A file that is not JSON or not a usable JSON
Schema makes the definition invalid.

### Variants

A definition may have the file `agent.variants.json` beside `agent.md`, described by the closed schema
[`schemas/agent-variants/v1/agent-variants.schema.json`](../schemas/agent-variants/v1/agent-variants.schema.json):

```json
{
  "schema": "https://schemas.handschuh.dev/llm/agent-variants/v1",
  "default": "champion",
  "variants": {
    "champion": {},
    "challenger": { "systemPromptFile": "challenger.md", "model": "haiku" }
  },
  "policy": { "type": "split", "weights": { "champion": 90, "challenger": 10 } }
}
```

A variant may hold `systemPromptFile` (a file directly beside `agent.md`, whose text is the system prompt), `tools`,
`allowCommands`, `maxRounds`, `provider`, `model` and `thinking`; a member it omits keeps the value of the definition,
and a variant has no output schema of its own. `default` and `policy` have the form and rules of
[request variants](requests.md#request-variants): `fixed` selects the default and `split` selects by weight. The values
of a run are those of the definition, then of the chosen variant, then of the options of the call (`--tools`,
`--allow-command`, `--max-rounds`, `--system`, and for `runAgent` `tools`, `allowCommands`, `maxRounds` and
`settings`). A variant named with `--variant` or the `variant` option of `runAgent` wins over the policy. An invalid
file, a prompt file of the chosen variant that cannot be read, and a variant that is not declared, which includes any
variant of an agent without the file and of an inline definition, fail the run before any provider call.

Every declared variant, applied to the definition, must satisfy
[`agent-definition/v1`](../schemas/agent-definition/v1/agent-definition.schema.json): a variant whose `tools` name `run`,
for example, needs a non-empty `allowCommands`, its own or that of the definition. Otherwise the agent is invalid,
whichever variant would be chosen: `runAgent` and `llm agent` fail with `CONFIGURATION_INVALID`, naming the variants
file and the variant, before any provider call, and `llm agent -h` lists the agent as unavailable. The options of the
call do not supply a missing `allowCommands`: `--allow-command` and the `allowCommands` of `runAgent` do not make such
an agent valid.

### The variant digest

Every record of every agent run, with a named agent, an inline definition or neither, carries `variant.digest`: the
SHA-256 of the canonical serialization of the system prompt, the definitions of the tools offered, the allowlist, the
round limit, the output schema (null without one), the provider, the model and the thinking the run used. The task, the
workspace, the names of the agent and of the variant and the description are not part of it. With a variants file the
records also carry `variant.name` and `variant.selection` (`fixed`, `split` or `explicit`). This digest is not the one
`llm req --dry-run` prints for a request. `llm runs --variant <digest>` lists the records of the runs that have it.

### Resumable agent sessions

`llm agent -c <prompt>` runs the agent as `llm agent <prompt>` does (with the
other options of `llm agent`) and saves the run as a new *agent session* under a
new chat ID, in the same session store that `llm -c` uses, selected by the same layered
configuration (`chatSessionStore`, `LLM_CHAT_SESSION_STORE` and
`LLM_CHAT_SESSION_ROOT`). A run that called
the provider is saved at its end whatever its stop reason: `final_answer`,
`max_rounds` or `error`. The handoff is that of `llm -c`: with `--print-chat-id`
stdout holds only the line `export LLM_CHAT_ID="<chat ID>"` and what the run
would print on stdout (the answer, or the agent-run/v1 document) goes to stderr;
without it the output is that of `llm agent <prompt>`.

```bash
eval "$(llm agent -c 'Find the TODO comments.' --workspace . --print-chat-id 2>/dev/null)"
llm agent --continue 'Which of them is the oldest?'
```

`llm agent --continue <prompt>` continues the agent session named by
`LLM_CHAT_ID`. The run starts from the saved history followed by the prompt as a
new user message, and at its end, whatever its stop reason, the same session
holds the earlier history followed by the messages of the run. A session that
stopped at `max_rounds` continues with the tool results of its last round.
Without `LLM_CHAT_ID`, or when it names no session in the store, the command
exits 1 with a `configuration_error` JSON object on stderr, calls no provider and
writes nothing.

- The history keeps, in order, each user message, each assistant message with its
  tool calls (`id`, `name`, `arguments`), after it one tool message for each call
  with its `toolCallId` and result, and each final answer.
- The workspace (as an absolute path), the tool selection and the allowlist of the
  run that started the session are stored with it and reused by `--continue`,
  whatever the current directory. `--workspace`, `--tools`, `--allow-command` and
  `--system` therefore cannot be given with `--continue`; `--max-rounds` and
  `--format` can.
- `-c` together with `--continue`, `--print-chat-id` without `-c`, and `-c`
  without a prompt are usage errors: exit status 2, a JSON error object on stderr,
  no provider call and no session written.
- The other kind of session is rejected: `llm agent --continue` refuses a chat
  session of `llm -c`, and `llm <prompt>` refuses an agent session. Each exits 1
  with a `configuration_error` object whose message names the command that
  continues that session (`llm <prompt>` or `llm agent --continue`), calls no
  provider and leaves the session file unchanged.
- An agent session is a document of the closed schema chat-session/v2
  (`schemas/chat-session/v2/chat-session.schema.json`): `schema`, `chatId`,
  `request` (the request without `credentials` and `messages`), `agent`
  (`workspace`, `tools`, `allowCommands`), `history` and `updatedAt`. Chat
  sessions of `llm -c` stay chat-session/v1 documents.

The stored `allowCommands` and the workspace tools confine a continuation exactly
as they confined the first run; there is no option that widens them on continue.

### Running an agent from a library

`runAgent` runs one agent run in the caller's process, with the loop and the
workspace tools of `llm agent`:

```ts
import { runAgent } from '@mchandschuh/llm';

const { run, chatId } = await runAgent({
  agent: 'reviewer', // or { systemPrompt, tools, allowCommands, maxRounds }
  prompt: 'Review the change.',
  workspace: '/path/to/repository',
  runStore,       // the configured run store when omitted
  sessionStore,   // no session is saved when omitted
  observer: (event) => console.log(event.type),
});
```

`agent`, `prompt` and `workspace` are required. `tools`, `allowCommands`,
`maxRounds` and `settings` (`provider`, `model`, `thinking`) replace the values
of the definition and of its chosen variant; `variant` names the [variant](#variants) to run, an inline
definition may hold `outputSchema`, and `provider`, `signal`, `tags` and `operationId` are those of a
completion. The call resolves with the agent-run/v1 document whatever its stop
reason, and rejects with an `LlmFailure`, before any provider call, when the run
cannot start. With `sessionStore` a run that called the provider is saved as a new
agent session, and `chatId` names it; it is null when no session was saved, also
when the store rejected the save.

A `runAgent` run appends the same child records and run record as `llm agent`
(see [Child runs of an agent run](#child-runs-of-an-agent-run)). With an
`operationId` each of them carries it and is a run-record/v5 document.

The `observer` receives, live and in order, a `tool-call` event when each tool
call ends and a `round` event when each round ends, as
[`schemas/agent-event/v1/agent-event.schema.json`](../schemas/agent-event/v1/agent-event.schema.json)
describes them; the run waits for a promise it returns, and an observer that
throws or rejects changes nothing. These events hold no content. Only with
`transcript: true` does the observer also receive a `message` event for each
message of the history: the system message, the prompt, each assistant message
with its tool calls and each tool result.
