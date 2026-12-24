# llm

Provider-agnostic structured LLM completion CLI and Node.js library.

To install a released version without a checkout, or to add the library to
another project, see [`RELEASE.md`](RELEASE.md), which also says how to release.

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

## Development

```bash
npm ci
npm run typecheck
npm test
# Run only tests whose names match a regular expression. Quote patterns with spaces or shell metacharacters.
npm run test:pattern -- 'provider validation fails'
# Equivalent native Node test-runner form:
npm test -- --test-name-pattern='provider validation fails'
npm run build
```

The CLI is available as `llm` when the user-local npm link is installed. See
`SKILL.md` for request/response contracts, CLI usage, provider configuration,
and Node.js library examples.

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
`budget` (see "Budgets").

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

The built-in `tempFile` store is the default and uses `/tmp/.llm/chat`. The
persistent `file` store defaults to `~/.llm/chat`. `LLM_CHAT_SESSION_STORE` and
the absolute `LLM_CHAT_SESSION_ROOT` environment variable override file
configuration.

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

## Providers

Completions use the `claude` provider by default. It runs the installed Claude
Code CLI (`claude -p`) non-interactively with the `sonnet` model, using the
CLI's own sign-in. Select OpenRouter with `"provider": "openrouter"`, which
needs `OPENROUTER_API_KEY`. Set `LLM_CLAUDE_EXECUTABLE` to use a different
`claude` executable and `LLM_CLAUDE_TIMEOUT_MS` to change the 10-minute
per-completion timeout. See `SKILL.md` for the exact invocation, structured
output, and tool calling through the claude provider.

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

## Following a call: events, outcome and cancellation

`complete` and `completeRequest` take an `observer`, a `CallObserver`, that
receives each event of the call, in order:

```js
import { complete } from '@mchandschuh/llm';

const response = await complete(request, {
  operationId: 'op-42',
  observer: async (event) => ledger.write(event),
});
```

llm waits for a returned promise to settle before it continues, so what the
observer stores before an attempt is stored before the provider has the
attempt. An observer that throws or rejects changes nothing about the call: its
result or rejection, its run record and the later events are the same. A call
without an observer behaves as before.

An event is a closed object of
[`schemas/call-event/v1/call-event.schema.json`](schemas/call-event/v1/call-event.schema.json)
(`CALL_EVENT_SCHEMA`; the TypeScript type `CallEvent` is a union discriminated
by `type`). Every event has `schema`, `type`, `runId` (that of the response or
result and of the run record), `operationId` (the option, or `null`) and `at`.

| `type` | When | Further members |
| --- | --- | --- |
| `call-started` | First. | none |
| `attempt-started` | Before llm hands a provider attempt to the provider. | `attempt`, from 1: retries after a failure, correction retries and tool rounds each count. |
| `attempt-ended` | When that attempt settles, before the next one starts. | `attempt`, `result`, `durationMs`, and the `usage` and `cost` the attempt reported. |
| `call-ended` | Last, exactly once, before the call returns or rejects. | `outcome`, `status`, `attempts` (the `attempt-started` events), `durationMs`, `usage`, `cost` and `errorCodes`; `status`, `durationMs`, `usage`, `cost` and `errorCodes` are those of the run record. |

No event holds content: no prompt, parameter value, file content, output, tool
argument, tool result, credential or error message. A missing cost is
`{ "amount": null, "currency": null, "source": "unknown" }`, never 0, and
`usage` holds only the counts that were reported.

An attempt's `result` is one of:

| `result` | Meaning |
| --- | --- |
| `answered` | The provider's `complete` resolved. |
| `unknown` | It rejected while the signal was aborted, with an error that is not an `LlmFailure`, or with `PROVIDER_REQUEST_FAILED` (a transport failure, an error status, a timeout, a CLI failure or an unreadable answer): llm cannot rule out that the provider received and performed the attempt, and there is no answer from it. |
| `failed` | The attempt gave no usable answer and llm is not in doubt about it: it rejected with any other `LlmFailure` while the signal was not aborted, such as `CONFIGURATION_INVALID`, or the signal aborted before the attempt was handed over. |

`failed` alone does not say whether a request was sent.

`outcome` says whether the caller got what the call was for and, if not, whether
llm can rule out that a provider performed an attempt whose answer the caller
does not have. The first rule that applies decides the one final `outcome`:

1. `succeeded`: `complete` returns status `success` or `tool_calls_pending`, or
   `completeRequest` resolves.
2. `unknown`: any attempt of the call has the result `unknown`, whatever
   attempts follow it and whatever the status is.
3. `cancelled`: the call ends with status `cancelled`.
4. `failed`: everything else, including a call that ended before its first
   attempt.

`succeeded` does not say that every attempt was answered: an earlier lost
attempt shows only in its own `attempt-ended` with result `unknown`.

At tag `0.6.0` the earlier rule applies: the last attempt decides, and
`tool_calls_pending` is `failed`.

A call that ends without an `attempt-started` handed nothing to the provider;
from an `attempt-started` on, the provider may have received that attempt. The
one exception llm knows of: a signal that aborts while the observer holds
`attempt-started` stops the attempt, which then ends as `failed` without having
been handed over, and never changes the outcome.

Cancel a call with `signal`. Once it is aborted, `complete` hands no further
attempt to the provider and returns status `cancelled` with one `CANCELLED`
error of phase `cancellation`, also when the attempt in flight rejects. A
`completeRequest` whose signal is aborted before its provider call makes none,
rejects with an `LlmFailure` of code `CANCELLED` and records status `cancelled`;
a rejection of the call in flight is passed on unchanged.

`operationId` is the caller's identifier of the operation a call belongs to, a
non-empty string. Every event carries it, and the run record stores it (as a
run-record/v5 document); it is never put in `tags`. llm does not use it to
detect or suppress a repeated call. Any other value refuses the call before the
provider: `complete` returns status `input_invalid` with one `REQUEST_INVALID`
error, and `completeRequest` rejects with that code.

## Dynamic requests

`llm req` runs a named request bundle from the configured request directory:

```text
llm req <request-name> [--parameters <json>] [--p-<path> <value>] [--format=full|raw] [--variant <variant>] [--debug] [--dry-run]
llm req <request-name> -h|--help
llm req -h|--help
```

`llm req -h` lists every resolvable request in the configured request directory
with its parameters-schema description, and lists request directories that fail
to load under "Unavailable requests" with the loader reason.
`llm req <request-name> -h` prints that request's parameters: each one as
`--p-<path> <value>` with its type or allowed values, required or optional
status, `defaults.json` default, description, and examples; nested
`--p-<parent>.<child>` and `--p-<array>[<index>]` paths; `oneOf`/`anyOf`
requirement groups; `x-llm-req-parameter` annotations such as file bindings
(mode, MIME type, purpose) and validation functions; and the request settings
from `defaults.json`. Help is read-only and never starts a provider. It is
recognized only immediately after `req` or after the request name; an unknown
or invalid request prints a `configuration_error` JSON entry and exits 1.

Request directories come from the layered `config.json` (`.config` in the
current directory, then `~/.llm`, then the directory named by `LLM_CONFIG`):
`requestsDirectory` names one directory and `requestDirectories` names an array
of them. Either key, or both, may be set:

```json
{
  "requestsDirectory": "/home/me/src/github/llm/requests",
  "requestDirectories": ["/home/me/src/github/sdlc/.llm/requests"]
}
```

Every entry must be an existing absolute directory path without `..`;
`requestDirectories` must be a non-empty array. A malformed value fails with a
`configuration_error` that names the key or the index, such as
`requestDirectories[1]`. Directories are searched with `requestsDirectory` first,
then `requestDirectories` in array order; entries that resolve to the same
directory are searched once. Layers combine per key, and a later layer's
`requestDirectories` array replaces an earlier one. A request name must exist in
exactly one directory: when it exists in more than one directory,
`llm req <request-name>` fails with a `configuration_error` naming every
matching directory, and `llm req -h` lists it under "Duplicate requests" rather
than letting one copy shadow another. A request's parameter schemas resolve
only within its own directory. Each direct child directory is one request whose assets
(`<name>.prompt.md`, `<name>.parameters.schema.json`, `<name>.defaults.json`,
and others) become the request task, settings, and schemas.

Request parameters come from `--parameters` (one complete JSON object) and
`--p-<path> <value>` assignments, validated against the request's parameter
schema. Assignment paths support nested (`--p-filters.owner`) and indexed
(`--p-sections[0].title`) forms. A parameter whose schema declares
`x-llm-req-parameter.file` is resolved into a file under the request's
`<files>`. Unprefixed options that name a schema parameter are rejected with a
`--p-` suggestion.

A schema node can also declare bespoke validation with
`x-llm-req-parameter.validation.function`, an inline JavaScript function called
as `fn(value, context)` before any file or provider work:

```json
"path": {
  "type": "string",
  "x-llm-req-parameter": {
    "validation": { "function": "(value, context) => context.fs.exists(value) || `missing: ${value}`" }
  }
}
```

A validator can also return
`{ valid: false, errors: [{ message, path?, remediation? }] }` to tell users
and agents how to fix a parameter. `llm req` prints one JSON error entry per
issue with `parameterPath` and `remediation`, and library callers catch a
`ParameterValidationFailure` whose `issues` carry the same fields.

Validators run synchronously with a 1000 ms timeout and a frozen context
(`path`, `value`, `parameters`, `schema`, `request`, `workingDirectory`, and
read-only `fs` helpers). The vm isolation is not a security sandbox, so only
configure request directories you trust.

The bundled `summarize` request declares `path` and `content` file parameters:

```text
llm req summarize --p-path notes.md
llm req summarize --p-content 'Inline text to summarize.' --format=full
```

`llm summarize --path <path> | --content <text>` remains as a compatibility
form. It maps `--path`/`--content` to those parameters and
`--provider`/`--model`/`--thinking` to request settings, then runs the same
`summarize` request.

Library callers use `completeRequest`, which applies the same loading,
parameter validation, file materialization, and single provider delegation:

```ts
import { completeRequest } from '@mchandschuh/llm';

const result = await completeRequest({
  requestName: 'summarize',
  parameters: { path: 'notes.md' },
});
console.log(result.content);
```

`completeRequest` returns the provider result (`content`, `toolCalls`, `decision`)
together with the run fields of the call: a new `runId`, `provider`, `model`,
`startedAt`, `durationMs`, `usage`, and `cost`, as in a response/v3 envelope. A
call that fails still rejects with its error and returns no run fields.

[`requests/README.md`](requests/README.md) is the authoritative contract for
request bundles, parameters, placeholder substitution, and file bindings.

### Variant digest and `--dry-run`

A variant is one concrete configuration of a request: what it asks and how it
asks it. Runs with the same variant digest used the same templates, output
schema, task schema, and settings; their parameter values and input files can
differ.

```text
llm req summarize --p-content 'Inline text.' --dry-run
```

`llm req <request-name> --dry-run` resolves the request without calling the
provider, prints the resolved variant with its digest as one JSON document on
stdout, and exits 0. `--format` does not change that document. Parameter
construction and validation still run, and so do placeholder substitution and
task-schema validation; a failure exits 1 with the same `configuration_error`
entry as a run. No provider is created, validated, or called, so a dry-run does
not check that an adapter is registered for `provider` or that credentials
exist. The files that file parameters name are not read or written, so a
missing file fails a run but not a dry-run, unless a validation function checks
for it.

For a request without a task schema and without a variants file the document
conforms to
[`schemas/variant/v1/variant.schema.json`](schemas/variant/v1/variant.schema.json).
It holds `schema`, `digest`, and the members that are hashed: the following,
`taskSchema` only for a request that has one.

| Member | Value |
| --- | --- |
| `promptTemplate` | The text of `<name>.prompt.md`, or the parsed object of `<name>.task.json`, before parameter substitution |
| `systemPrompt` | The text of `<name>.prompt.system.md` before substitution; `null` when there is none |
| `outputSchema` | The parsed `<name>.outputSchema.json` before substitution; `null` when there is none |
| `taskSchema` | The parsed `<name>.taskSchema.json` before substitution; absent, not `null`, when there is none |
| `provider` | The provider a run would use; `claude` by default |
| `model` | The model a run would use; by default the provider's default model, `sonnet` for claude |
| `thinking` | The thinking level a run would use; `high` by default |
| `tools` | The tool definitions; `[]` unless the chosen variant declares tools (see "Request variants") |
| `limits` | `maxFailedAttempts` and `maxIterations` (3 and 3 by default), and the tool-round limits `maxToolRounds` and `maxToolCalls`, `null` when no tool options are given |

The digest is the SHA-256 of the canonical serialization of those members,
written as 64 lowercase hexadecimal characters: nine members for a request that
has a task schema, and eight, without `taskSchema`, for a request that has none.
`schema` and `digest` are not hashed. The canonical serialization is JSON with:

- object members sorted by key in ascending UTF-16 code-unit order at every
  depth, and array elements in their given order;
- no whitespace between JSON tokens;
- strings and numbers written as `JSON.stringify` writes them;
- UTF-8 encoding.

Template files are read as UTF-8 and their text is taken exactly as read, line
endings and trailing newline included. JSON assets (`task.json`,
`outputSchema.json` and `taskSchema.json`) are hashed as their parsed values, so
their key order and whitespace do not change the digest.

The prompt text and the system prompt text of a request bundle are sent as
text, after parameter substitution, and are never read as a file reference: a
text that is the path of a file, such as `notes.txt`, or that looks like a path
is sent as it stands. `promptTemplate` and `systemPrompt` are therefore the text
a run sends, before parameter substitution. A request given to `complete` keeps
source resolution: a `task` or `systemPrompt` string that names a file under the
configuration root is replaced by the content of that file.

A request that has a task schema prints a variant/v3 document
([`schemas/variant/v3/variant.schema.json`](schemas/variant/v3/variant.schema.json),
`https://schemas.handschuh.dev/llm/variant/v3`), with or without a variants
file: the members above with `taskSchema`, and `name`, the chosen variant's
name, exactly when the request has a variants file. For a request without a task
schema and with a variants file the document is the variant/v2 document of
"Request variants" below, which adds `name`. The name is never hashed.

The digest of a request without a task schema is unchanged: it is the digest llm
computed before the task schema became a member. The digest of a request with a
task schema differs from the one llm computed before, so the run records of such
a request that were stored before and after that change carry different
digests; stored records are not rewritten.

Parameter values are not part of the variant: they are inputs, so a request has
the same digest for every value. The parameter schema and input files are not
members either.

The library computes the same digest with `variantDigest(inputs)`, where
`inputs` is a `VariantInputs` object with the eight members and the optional
`taskSchema`. An omitted `systemPrompt`, `outputSchema`, or tool-round limit
counts as `null`, and omitted `tools` as `[]`; an omitted or `null`
`taskSchema` is not hashed. The package also exports the `RequestVariant` type
of the printed document and the `VARIANT_SCHEMA` constant:

```ts
import { variantDigest, VARIANT_SCHEMA, type RequestVariant } from '@mchandschuh/llm';
```

### Request variants

A request bundle may declare named variants in the optional asset
`<request-name>.variants.json`, which conforms to
[`schemas/request-variants/v1/request-variants.schema.json`](schemas/request-variants/v1/request-variants.schema.json).
It holds `schema` (`https://schemas.handschuh.dev/llm/request-variants/v1`),
`default` (the name of one declared variant) and `variants` (at least one
variant, keyed by its name):

```json
{
  "schema": "https://schemas.handschuh.dev/llm/request-variants/v1",
  "default": "base",
  "variants": {
    "base": {},
    "brief": { "model": "haiku", "thinking": "low" },
    "alt": {
      "promptFile": "report.alt.prompt.md",
      "provider": "openrouter",
      "model": "openai/gpt-5-nano",
      "limits": { "maxIterations": 2 }
    }
  }
}
```

Every member of a variant is optional and overrides the bundle's value; a member
the variant omits keeps it, so `{}` asks exactly as the bundle does:

| Member | Overrides |
| --- | --- |
| `promptFile` | `<name>.prompt.md`, or `<name>.task.json`: the file is read with the kind of the bundle's own task source |
| `systemPromptFile` | `<name>.prompt.system.md` |
| `outputSchemaFile` | `<name>.outputSchema.json` |
| `provider`, `model`, `thinking` | the settings of `defaults.json` |
| `tools` | the tool definitions (the shape of tool-definition/v1), sent with the other tool options as the request's `toolOptions`, without `autoInvoke` |
| `limits` | `maxFailedAttempts`, `maxIterations`, `maxToolRounds`, `maxToolCalls` |

A file member names a file directly in the request's bundle directory (no path
separator), and is loaded with the rules of the asset it replaces. The settings
resolve in this order, later ones winning: `defaults.json`, the chosen variant,
then the explicit settings of the caller (`CompleteRequestOptions.settings`).
Parameter values are substituted into the chosen variant's files as into the
bundle's own.

`llm req <request-name> --variant <variant>` and `CompleteRequestOptions.variant`
choose a variant by name; without a choice the `default` variant applies.
`--variant` without a value is a usage error (exit 2). A name the bundle does
not declare, any name for a bundle without a variants file included, fails with
a `configuration_error` (an `LlmFailure` of code `CONFIGURATION_INVALID`) that
names the unknown name and every declared variant, or says that the request
declares none, before any provider call. A variants file that does not validate
against the schema, whose `default` names no declared variant, or whose chosen
variant names a file that cannot be loaded fails the same way. The variants file
and the files of the chosen variant are read when the request is resolved, for a
run and for `--dry-run`; the request listing and `llm req <request-name> -h` do
not read them.

For a bundle with a variants file and no task schema, `--dry-run` prints the
chosen variant as a document of
[`schemas/variant/v2/variant.schema.json`](schemas/variant/v2/variant.schema.json):
the members of variant/v1, `schema` being the variant/v2 identifier
(`https://schemas.handschuh.dev/llm/variant/v2`), plus `name`, the chosen
variant's name. The variant inputs are the chosen variant's resolved values,
and `digest` is `variantDigest` of them; the name is not hashed, so the digest
of the `base` variant above equals the digest of the same bundle without a
variants file. A bundle without a variants file prints variant/v1 as before. A
bundle that has a task schema prints variant/v3 in both cases (see "Variant
digest and `--dry-run`").
The run record that `completeRequest` appends carries `variant.name` beside
`variant.digest` for such a bundle, the default variant included.

```ts
import { completeRequest } from '@mchandschuh/llm';

const result = await completeRequest({ requestName: 'report', variant: 'brief' });
```

#### Selection policies

A variants file may declare how the variant is selected when the caller names
none. A file with a `policy` conforms to
[`schemas/request-variants/v2/request-variants.schema.json`](schemas/request-variants/v2/request-variants.schema.json)
(`https://schemas.handschuh.dev/llm/request-variants/v2`): request-variants/v1
plus the required `policy`, a closed object that is either `{ "type": "fixed" }`
or `{ "type": "split", "weights": { "<variant>": <weight>, ... } }`, where each
weight is a non-negative integer and at least one weight is greater than 0:

```json
{
  "schema": "https://schemas.handschuh.dev/llm/request-variants/v2",
  "default": "champion",
  "variants": { "champion": {}, "challenger": { "model": "haiku" } },
  "policy": { "type": "split", "weights": { "champion": 90, "challenger": 10 } }
}
```

- `fixed` selects the `default` variant, and so does a request-variants/v1 file,
  which has no policy.
- `split` selects one of the variants its `weights` name with a probability
  proportional to its weight, so a variant of weight 0, or one `weights` does not
  name, is never selected by the policy. Each call that selects by `split`
  draws a new random seed; the selection itself is a deterministic function of
  the policy, the `default`, the explicit choice and an integer seed
  (`src/variant-selection.ts`, internal and not exported from the package).
- An explicit `--variant <variant>` (or `CompleteRequestOptions.variant`)
  always wins over the policy, for a variant of weight 0 too.
- A `split` whose `weights` name a variant the file does not declare, whose
  weights are all 0, or a request-variants/v2 file without a `policy`, fails with
  a `configuration_error` before any provider call, like any invalid variants
  file. The selection applies to the run and to `--dry-run` alike.

A record that `completeRequest` appends for a bundle with a variants file is a
document of
[`schemas/run-record/v2/run-record.schema.json`](schemas/run-record/v2/run-record.schema.json):
run-record/v1 plus `variant.selection`, which notes how `variant.name` was
chosen: `explicit` when the caller named the variant, otherwise the type of the
policy that selected it (`fixed`, `split`). `variant.name` and `variant.selection`
are present together. Every other record, a bundle without a variants file
included, stays a run-record/v1 document unless its request's data policy stores
content (run-record/v3, see "Data policies"), and the `jsonl` run store accepts
every version.

`llm variant promote <request-name> <variant>` makes a variant the default:

```bash
llm variant promote report challenger
```

It rewrites the variants file of the request that `llm req <request-name>`
loads: `default` becomes `<variant>`, a `split` policy is reset to
`{ "type": "fixed" }`, a request-variants/v1 file stays a v1 document, and every
other member keeps its value. It prints one JSON document of
[`schemas/variant-promotion/v1/variant-promotion.schema.json`](schemas/variant-promotion/v1/variant-promotion.schema.json)
with `schema`, `request`, and `before` and `after`, each `{ name, digest }`: the
variant that was the default and the promoted one, with the variant digests
that `llm req <request-name> --dry-run --variant <name>` prints. The digests are
resolved without parameter values, so the command takes none. A promotion neither
reads nor writes the run store and changes no variant's digest, so earlier records
keep theirs. An undeclared variant, a bundle without a variants file, a request
that no configured directory holds and an invalid variants file each exit 1 with a
`configuration_error` on stderr, print nothing on stdout and leave the file
unchanged; a missing or extra argument is a usage error (exit 2).

## Run records

Every completion appends one durable, schema-validated run record to a run
store, so that runs made before anything measures them are never lost. One
record is appended per call: `complete`, every chat turn, `completeRequest`
and each CLI completion command (`llm <request.json>`, `llm -p`, `llm -c`,
`llm <prompt>`, `llm req` and `llm summarize`). A failed call is recorded too,
and so is a call that `completeRequest` rejects. Help, `--version`,
`llm req <name> --dry-run` and a usage error (exit 2) run no call and append
nothing.

A record conforms to
[`schemas/run-record/v1/run-record.schema.json`](schemas/run-record/v1/run-record.schema.json)
(or, for a run of a bundle with a variants file, to
[`schemas/run-record/v2/run-record.schema.json`](schemas/run-record/v2/run-record.schema.json),
which adds `variant.selection`; or, for a request run whose data policy stores
content, to
[`schemas/run-record/v3/run-record.schema.json`](schemas/run-record/v3/run-record.schema.json),
which adds `content`, see "Data policies"; or, for a round of `llm agent`, to
[`schemas/run-record/v4/run-record.schema.json`](schemas/run-record/v4/run-record.schema.json),
which adds `toolCallDetails`, see "Child runs of an agent run"; or, for a call with
an `operationId` and for the record of an `llm agent` run, to
[`schemas/run-record/v5/run-record.schema.json`](schemas/run-record/v5/run-record.schema.json),
which holds every member of the versions before it and adds `operationId` and
`aggregatesChildRuns`) and holds:

| Group | Members |
| --- | --- |
| Identity | `runId` (the `runId` of the response/v3 envelope), `tags`, and the optional `requestName`, `requestDirectory`, `variant` (`digest`, and `name` and `selection` for a bundle with a variants file), `parentRunId` and `evaluationId` |
| Inputs | `inputDigest`, the SHA-256 of the canonical serialization of `{ parameters, files }` (names and content digests of the files, never paths); `null` when the call failed before its inputs were resolved |
| Execution | `provider`, `model`, `attempts` (provider calls made), `failedAttempts`, `correctionRetries`, `toolRounds`, `toolCalls`, `stopReason` (the decision of the last provider response), `startedAt`, `durationMs` |
| Operation | only in run-record/v5: `operationId`, the caller's option (see "Following a call: events, outcome and cancellation"), and `aggregatesChildRuns`, `true` on the record of an `llm agent` run, whose usage and cost are the sums of its child runs |
| Usage and cost | `usage` and `cost` as in response/v3, with the `reported` or `unknown` cost source |
| Outcome | `status` (the response/v3 status), `schemaValid` (`null` unless an output was checked against the output schema) and `errorCodes` |

Without a data policy a record holds digests and never content: no parameter
value, prompt, message, file content, output or credential; only a request's
data policy (see "Data policies") adds content, in a run-record/v3 record. The optional members that a later version
fills (`parentRunId`, `evaluationId`) are in the schema now so that filling
them does not change it; llm fills `evaluationId` only for the case runs of
`llm eval` and `parentRunId` only for the evaluator runs of `llm eval` (see
"Evaluation sets: `llm eval`" and "The evaluator grader") and for the records of an
`llm agent` run (see "Child runs of an agent run"), and no other record carries
either.
A `completeRequest` record
carries the `variant.digest` that `llm req <request-name> --dry-run` prints for
the same options, `variant.name` when the bundle has a variants file (the name
of the chosen variant, the default included; see "Request variants"), and the
directory of the request bundle it loaded (`null` when none was located).

### The run store

`RunStore` is the interface of a store: `append(record)`, `read(runId)` and
`iterate(range)`, whose range holds an optional inclusive `from` and `to` that
bound `startedAt`. Its optional methods `appendSignal(signal)` and `readSignals(runId)` store quality signals (see "Quality signals"), and its optional method
`prune(cutoff, options)` removes what is older than the cutoff (see "Pruning runs: `llm runs prune`"). `RunStoreFactory.register(type, factory)` adds a store type
and `RunStoreFactory.createRunStore(config)` creates the store of a
configuration. `resolveRunStoreConfig()` resolves the configuration like the
chat-session store does: the `runStore` member (`type` and `rootDirectory`) of
`config.json` in `<working directory>/.config`, then in `~/.llm`, then in the
directory `LLM_CONFIG` names, each later layer winning (a relative
`rootDirectory` resolves against the working directory), then the environment
variables `LLM_RUN_STORE` (the type) and `LLM_RUN_STORE_ROOT` (an absolute
directory), which win over every file. Without a setting the store is the
default `jsonl` store under `~/.llm/runs`. The member `runStore.retention` of the
same layers is the default duration of `llm runs prune` (see "Pruning runs: `llm runs prune`"); no
other command reads it. A configured value that is not a
non-empty string, a relative `LLM_RUN_STORE_ROOT` and an unregistered type fail
with `CONFIGURATION_INVALID`.

```json
{ "runStore": { "type": "jsonl", "rootDirectory": "/var/lib/llm/runs" } }
```

The default `jsonl` store keeps one file per UTC day of `startedAt`,
`<root>/<YYYY-MM-DD>.jsonl`, with one record per line. It is append-only: a
record is validated against the run-record version its `schema` member names (v1,
v2 or v3) and appended, and no byte already written is rewritten and no record is
edited. Only `llm runs prune` removes records and signals, and only the ones
older than its cutoff. The root is created on
the first append. Records are validated again when they are read, each against the version it names: `iterate`
yields every valid record of its range and, for each line that is not a valid
run record, an entry that names the file and the 1-based line number
(`{ invalid: { file, line, reason } }`) instead of skipping it, and `read`
rejects with an error naming the file and the line when the line that holds the
run ID is invalid.

A call appends to `CompletionOptions.runStore` (or `runStore` of a chat session
or of `completeRequest`'s options) when given, otherwise to the configured
store. A store that cannot be resolved or written never loses the result: the
call returns it unchanged and reports the failure as one added entry of the
response's `errors` (and of `completeRequest`'s result, which has an `errors`
member that is empty unless the record or a signal could not be appended): `CONFIGURATION_INVALID`
for a store that cannot be resolved, `SOURCE_RESOLUTION_FAILED` for a failed
append, each with a message that names the run store. `llm req` and
`llm summarize` print these errors in their `--format=full` envelope and keep
their exit status. A call that rejects keeps its rejection, so a failed append
of its record is not reported.

### Data policies

By default a run record holds digests and never content. A request can decide
otherwise: its data policy is `dataPolicy`, an object with the required
`storeContent` and the optional `redact`, in its
`<request-name>.defaults.json`:

```json
{
  "model": "sonnet",
  "dataPolicy": { "storeContent": "all", "redact": ["token"] }
}
```

| `storeContent` | The run record of a call of the request holds |
| --- | --- |
| `none` (the default) | digests only: the run-record/v1 record (run-record/v2 for a run with a named variant) that the call writes without a policy |
| `inputs` | `content.parameters`, the constructed parameter object of the call (the object `inputDigest` is computed over) without the names in `redact` |
| `outputs` | `content.output`, the content the call returned |
| `all` | both |

`redact` is an array of non-empty names of top-level parameters. A redacted
parameter is never stored, whatever its value and whatever `storeContent`
says, and no value of it appears in any file of the store; `inputDigest` is still
computed over the whole parameter object.

The configuration can set the policy per request name, and wins over the bundle.
The member `dataPolicies` of `config.json` is an object whose member names are
request names and whose values have the shape of `dataPolicy`. The layers are
those of the run store configuration (`<working directory>/.config`, then
`~/.llm`, then the directory `LLM_CONFIG` names), a later layer winning, and a
later layer's entry for a request name replaces an earlier layer's entry. A
configured entry's `storeContent` replaces the bundle's, while every name in the
bundle's `redact` stays redacted beside the names of the entry's `redact`:

```json
{ "dataPolicies": { "summarize": { "storeContent": "outputs" } } }
```

Only the run records of requests store content: `completeRequest`, `llm req`
and `llm summarize` (a request run) follow the policy of their request name.
`complete` calls, chat turns, `llm -p`, `llm -c`, `llm agent` and the records
that the CLI appends for an invocation that failed before a call never store
content. A record with content is a
[`schemas/run-record/v3/run-record.schema.json`](schemas/run-record/v3/run-record.schema.json)
document: run-record/v2 with the optional closed object `content`, whose members
are `parameters` (an object) and `output` (a string or `null`). A member is present
only when the policy stores it and the call produced it: a call that rejects
(a provider failure, for example) has the `parameters` it constructed and no
`output`, and a call that fails before its parameters are constructed has no
`content`, so its record stays run-record/v1 or run-record/v2. The `jsonl` store
validates each record against the version it names (v1, v2, v3, v4 or v5) and stores and
reads every version alike.

A policy that has not the shape above (a `storeContent` other than `none`,
`inputs`, `outputs` or `all`, a `redact` that is not an array of non-empty
strings, a member it does not define, or a `dataPolicies` that is not an object)
makes `completeRequest`, and so `llm req` and `llm summarize`, reject with
`CONFIGURATION_INVALID` before any provider call. The policy is not a variant
input: the variant digest of `llm req <name> --dry-run` is the same with and
without it. Content is stored where the run store is, locally; nothing is sent
anywhere by it.

### Tags

Callers attach tags to their runs: `CompletionOptions.tags` (`tags` of
`CompleteRequestOptions` and of the chat session options) is a map of string
keys to string values, and the CLI takes a repeatable `--tag key=value` on every
completion command. The value is split at its first `=`. A value without `=`,
an empty key and a key given twice are usage errors (exit 2) that append no
record.

```text
llm -p 'Say hello.' --tag team=core --tag run=7
```

`npm test` points the store at a temporary root through
`tests/support/run-store-guard.ts`, which sets `LLM_RUN_STORE` and
`LLM_RUN_STORE_ROOT`, so no test writes into `~/.llm/runs`.

### Listing runs: `llm runs`

`llm runs` lists the runs of the configured run store, newest first, and
`llm runs show <run-id>` prints one record, its child runs and its signals. Both read the store that
`resolveRunStoreConfig()` selects (`LLM_RUN_STORE_ROOT` and the `runStore`
configuration apply as for every command) and only read it: they append no
record, create no file or directory, and change no byte. A root that does not
exist holds no runs and stays absent. They start no provider.

```text
llm runs [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>]
         [--operation <id>] [--tag key=value]... [--metric <name>[<op><value>]] [--since <time>]
         [--until <time>] [--limit <n>] [--format=table|jsonl]
llm runs show <run-id>
llm runs -h
```

`runs` as the first argument selects the command before any other argument is
read, so `llm runs` lists runs and no longer continues the `LLM_CHAT_ID` session
with the prompt `runs` (every other bare prompt continues it as before).
Each option takes its value as the next argument or after `=`, and every option
but `--tag` may be given once. A run is listed when it matches every given
option:

| Option | Matches the runs whose |
| --- | --- |
| `--request <name>` | `requestName` equals the name |
| `--variant <digest-or-name>` | `variant.digest` or `variant.name` equals the value |
| `--model <m>`, `--provider <p>`, `--status <s>` | `model`, `provider` or `status` equals the value |
| `--operation <id>` | `operationId` equals the ID: the runs of one operation (see "Runs of one operation" below); a run without `operationId` is never selected |
| `--tag key=value` | `tags` hold that pair; repeat the option to require several pairs (split at the first `=`, the key is not empty and not repeated) |
| `--metric <name>[<op><value>]` | have a signal of that metric (see below) |
| `--parent <run-id>` | `parentRunId` equals the run ID: the child runs of that run, such as the rounds of an `llm agent` run (see "Child runs of an agent run"); a run without `parentRunId` is never selected |
| `--since <time>`, `--until <time>` | `startedAt` is at or after, or at or before, the time (both ends are inclusive) |
| `--limit <n>` | only the `n` newest of the matching runs are listed; a positive integer |

A run without the member an option names (no `requestName`, a `null` provider,
no `variant`, no `operationId`) matches no filter on that member.

**Runs of one operation.** `--operation <id>` (also `--operation=<id>`) selects the runs
whose record carries that `operationId`, the caller's option of `complete` and
`completeRequest` (see "Following a call: events, outcome and cancellation"); `llm runs`,
`llm runs summary` and `llm runs export` take it, combined with the other options, and
`llm runs summary --by operation` totals each operation separately. `llm agent`, `runAgent`
and `runAgentSession` record no `operationId`, so `--operation` selects none of their runs.
An agent run is totalled once under an operation only when its own record and its round
records carry that `operationId`: the record of the run itself then adds nothing to the
tokens and the cost (see "Summarizing runs: `llm runs summary`").

`--metric <name>[<op><value>]` keeps the runs that have a signal of the metric
`<name>` (a signal metric name, [quality signals](#quality-signals)) and, when an
operator and a value are given, a signal whose `value` satisfies the comparison
`signal.value <op> value`. `<op>` is one of `=`, `!=`, `<`, `<=`, `>` and `>=`, and
`<value>` is a JSON number: `--metric review.score` keeps the runs with any
`review.score` signal, `--metric 'review.score>=0.5'` those with a `review.score` of
at least `0.5`. A run matches when one of its signals of the metric satisfies the
comparison, whichever of them was recorded first or last; the signals are read with
the store's `readSignals`, and only when `--metric` is given. `--limit` applies after
`--metric` and the other options, to the runs they leave. A value with `<`, `>` or
`!` needs quotes in a shell. A store that does not implement `readSignals` has no
signals, so `--metric` keeps no run. `--metric` may be given once and `llm runs summary`
does not take it. A time is an ISO 8601 date or
timestamp (`2026-06-01`, `2026-06-01T10:00:00Z`, `2026-06-01T10:00:00+02:00`; UTC
when it has no offset) or a duration back from the time of the command: a
positive integer and one unit of `s`, `m`, `h`, `d` or `w`, for example `24h` or
`7d`.

`--format=table` (the default) prints a header line (`RUN_ID`, `STARTED_AT`,
`STATUS`, `REQUEST`, `PROVIDER`, `MODEL`, `DURATION_MS`) and one line per run,
a missing value written `-`; with no match it prints the header alone.
`--format=jsonl` prints each run record as stored, one JSON object per line, and
nothing when no run matches. `llm runs show <run-id>` prints the record with that
run ID as one line of JSON, then the record of every child run (every run whose
`parentRunId` is that run ID) oldest `startedAt` first, one line each, and then each
signal recorded for the run, one signal/v1
document per line, in the order they were recorded (a run without child runs and
signals prints its record alone; the stored documents are printed, so every line names
its own `schema`). `llm runs --parent <run-id>` (also `--parent=<run-id>`) lists the same
child runs with the other options, newest first. Child runs are listed one level deep.
A store without `readSignals` has no signals. Exit statuses: `0` success; `1` when the store holds a line that
is not a valid run record (the valid runs are still listed, and a line on stderr
names the file and the line number of each invalid line), when `show` finds no
record with the ID (the JSON error envelope with status `input_invalid`, code
`REQUEST_INVALID`; a line that holds the ID but is invalid gives
`configuration_error`, `SOURCE_RESOLUTION_FAILED`, with a message that names the
file and the line), when a signal of the run that `show` or `--metric` reads cannot
be read (a line of the signal file that holds the run's ID and is not a valid signal:
the same envelope, a message that names the file and the line, nothing on stdout, not
even the record), or when the run store cannot be resolved (`configuration_error`,
`CONFIGURATION_INVALID`); `2` for a usage error (the JSON error envelope on
stderr, nothing on stdout): an unknown option, an option without a value, a
repeated option other than `--tag` (`--parent` and `--operation` included), a `--limit`, `--since`, `--until`,
`--metric`, `--parent` or `--format` value that is not accepted (`--metric` takes a metric name
and optionally an operator and a number), a `--since` after the `--until`, a
`--tag` value without `=` or with an empty key, a further argument, and a missing
or extra run ID for `show`. `llm runs -h` prints this usage without reading a
store.

The filter is a library function that later summaries and exports share:
`selectRuns(store, filter)` reads `store.iterate` and resolves to `{ runs,
invalid }`, the matching records newest first (at most `filter.limit`) and every
invalid-line entry the store reported, whatever the filter. The members of
`RunFilter` are `requestName`, `variant`, `model`, `provider`, `status`, `operationId`
(keeps the records whose `operationId` equals it, never a record without one), `tags`,
`since` and `until` (Dates, inclusive, also passed to the store as its range),
`metric` (`RunMetricFilter`: `{ name, op?, value? }`, `op` and `value` given together or
not at all, applied before `limit`; `readSignals` is called only when `metric` is given,
and a rejection of it rejects `selectRuns`) and `limit`. `parseRunTime(text, now)` returns the Date of a time text as above, or
`undefined`.

### Pruning runs: `llm runs prune`

`llm runs prune` is the one command that removes data from the run store: it
removes every run record whose `startedAt` and every signal whose `recordedAt`
lies before a cutoff, the time of the command minus a duration, from the store
that `resolveRunStoreConfig()` selects. Nothing prunes automatically (not an
append, not a timer, not any other command).

```text
llm runs prune [--older-than <duration>] [--dry-run]
```

`--older-than <duration>` (or `--older-than=<duration>`) is a positive integer
and one unit of `s`, `m`, `h`, `d` or `w`, for example `30d`; an ISO date is not
accepted. Without it the command uses the configured retention, the member
`retention` of `runStore` in `config.json` (the layers of `resolveRunStoreConfig()`, a
later layer winning), a duration of the same form: `{ "runStore": { "retention": "90d" } }`.
`--older-than` wins over `runStore.retention`, and no other command or call reads it.
`--dry-run` removes nothing and changes no file.

A record or signal at or after the cutoff stays unchanged, also when a day file
holds records on both sides of it; the `jsonl` store rewrites such a file through a
temporary file and a rename, removes a file left with no line, and keeps every line
that is not a valid record or signal. The command prints one line on stdout and
exits 0:

```text
Removed 2 run records and 3 signals older than 2026-12-10T10:00:00.000Z.
Would remove 2 run records and 3 signals older than 2026-12-10T10:00:00.000Z.
```

The second form is the output of `--dry-run`, with the counts a removal would give;
the cutoff is an ISO 8601 UTC timestamp. Exit statuses: `2` for a usage error (the JSON
error envelope with status `input_invalid` and code `REQUEST_INVALID` on stderr,
nothing on stdout): an `--older-than` that is not a duration, an option without a
value, a repeated or unknown option, a further argument, and no `--older-than` with
no configured `runStore.retention`; `1` for a run store that cannot be resolved, a
store that does not implement `prune`, or a configured `retention` that is not a
duration (the envelope with status `configuration_error`, code `CONFIGURATION_INVALID`
and phase `configuration`). No failure changes a file.

The library side is the optional `RunStore` method `prune(cutoff, options)`, which
removes the records and signals before the `cutoff` Date (with `options.dryRun`,
only counts them) and resolves their counts, `{ records, signals }`
(`RunStorePruneResult`; `RunStorePruneOptions`); the `jsonl` store implements it, and
a store without it cannot be pruned. Pruning is meant to be run by hand or from a
scheduler of your own, not while another process appends to the same store: a record
appended between the read and the rewrite of a day file can be lost.

## Quality signals

Quality is often known only after the run, and by someone else. A quality
signal is one number about one run, attached by the run ID that `llm` returned
(`runId` of the response/v3 envelope, the `runId` of the run record). A signal
conforms to
[`schemas/signal/v1/signal.schema.json`](schemas/signal/v1/signal.schema.json)
and holds `schema`, `runId`, `metric`, `value`, `source`, `recordedAt` and the
optional `sourceId` and `note`:

- `metric` is a free-form dotted identifier of segments that start with a
  letter (`accepted`, `review.high_findings`); the schema names no metric.
- `value` is any JSON number; a yes/no metric uses 0 and 1.
- `source` is `deterministic` (recorded by `llm` itself), `evaluator`,
  `consumer` or `person`.

Signals are appended to the run store as records of their own and are never
edited, and a signal never changes the run record it points to.

```text
llm feedback <run-id> --metric <name> --value <number> [--source consumer|person] [--note <text>]
```

`llm feedback` records a signal for a run in the configured run store (see "The
run store"). Each option also takes the form `--option=value`; `--value` is a
JSON number literal (`1`, `0.5`, `-2.5`, `1e3`); `--source` is `consumer` unless
given. On success it prints the stored signal as one JSON object on stdout and
exits 0. A run ID that the store does not hold is refused: it prints the JSON
error object (`status` `input_invalid` and one error with the code
`REQUEST_INVALID` and a message that names the run ID) on stderr and exits 1, and
nothing is written; so does a store that cannot be resolved or written
(`configuration_error`, with `CONFIGURATION_INVALID` or `SOURCE_RESOLUTION_FAILED`).
A missing run ID, a missing or repeated `--metric` or `--value`, a `--value` that
is not a number, a `--source` other than `consumer` and `person`, an empty
option value and an unknown option are usage errors (exit 2) that write
nothing. `llm feedback` as the first argument always selects this command, and
it appends no run record of its own.

The library function does the same, with the same refusals as `LlmFailure`
rejections:

```ts
import { recordSignal } from '@mchandschuh/llm';

const signal = await recordSignal({ runId, metric: 'review.accepted', value: 1, source: 'person', sourceId: 'alice' });
```

`recordSignal(input, options)` takes `runId`, `metric`, `value` and the optional
`source` (default `consumer`), `sourceId` and `note`, and `options.runStore` (a
store to use instead of the configured one). It sets `schema` and `recordedAt`,
resolves the stored signal, and appends nothing unless the signal validates and
the store holds the run: `REQUEST_INVALID` (phase `request`) for an invalid
signal or an unknown run ID, `CONFIGURATION_INVALID` for a store that cannot be
resolved or implements no `appendSignal`, and `SOURCE_RESOLUTION_FAILED` when
the store's `read` or `appendSignal` fails.

### Signals in the run store

`RunStore` has two optional methods for signals, `appendSignal(signal)` and
`readSignals(runId)`; a store that implements neither keeps working and receives
no signals. `appendSignal` validates the signal against signal/v1 (an invalid one
is rejected without writing) and appends it; `readSignals` resolves the signals of
that run in the order they were appended, an empty list for a run without any.

The default `jsonl` store keeps signals in files of their own,
`<root>/signals/<YYYY-MM-DD>.jsonl` (the UTC day of the append), one signal per
line, append-only like the run records. Reading run records (`read` and
`iterate`) never reads them, so no run-record file changes and no signal line is
reported as an invalid run-record line. `readSignals` validates the lines it
reads and rejects with an error that names the file and the 1-based line number
when a line that holds the run ID is not a valid signal.

### Deterministic signals

`llm` itself records two signals, with the source `deterministic`, in the store
the run record went to, right after the run record and only when that record was
appended. With `eval.pass` and `eval.score`, which `llm eval` records on its case
runs (see "Evaluation sets: `llm eval`" and "The evaluator grader"), they are the only
metric names `llm` defines.

| Metric | Recorded for | Value |
| --- | --- | --- |
| `llm.parameters_valid` | every `completeRequest` call (so `llm req` and `llm summarize`) that reached the construction of its parameters | 1 when the parameters were constructed and passed the parameter schema and the request's validation functions; 0 when constructing or validating them failed (the call still rejects as before) |
| `llm.schema_valid` | every run whose record has a `schemaValid` that is not `null`: a `complete` call or chat turn with an output schema, and a `completeRequest` call whose bundle has an output schema | 1 when `schemaValid` is true, 0 when it is false |

When a `completeRequest` call returns and its bundle has an output schema, the
record's `schemaValid` is true when the returned content parses as JSON and
satisfies that output schema after parameter substitution, and false otherwise;
the call's result is unchanged by the check. Without an output schema, and for a
call that rejects, `schemaValid` stays `null`. `llm.parameters_valid` is recorded
before `llm.schema_valid`.

A failed signal append is reported like a failed record append: a call that
returns keeps its result and adds one error to `errors`
(`SOURCE_RESOLUTION_FAILED`, with a message that names the run store); no further
signal of the call is appended, and a call never reports more than one store
failure. A call that rejects keeps its rejection.

### Summarizing runs: `llm runs summary`

`llm runs summary` groups the runs of the configured run store and prints, for each
group, how many runs it holds, how many failed, their tokens, their reported cost,
their latency and their quality signals. It selects the runs with the filter of `llm runs` (`selectRuns`) and,
like `llm runs`, only reads the store that `resolveRunStoreConfig()` selects: it
appends no record, creates no file or directory (a root that does not exist holds
no runs and stays absent) and starts no provider.

```text
llm runs summary --by request|variant|model|provider|operation|tag:<key>
         [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>]
         [--operation <id>] [--tag key=value]... [--since <time>] [--until <time>] [--limit <n>]
         [--format=table|json]
```

`summary` directly after `runs` selects this command (so do `export` and `cache-reuse`, see below, `show` and
`prune`); every other further argument of `llm runs` stays a usage error. Each option takes its value as the next argument or
after `=`, `--by` is required, and every option but `--tag` may be given once. The
filter options and `--limit` take the values and forms they take for `llm runs`
(see above), and `--limit` keeps the `n` newest of the matching runs before they are
grouped.

`--by` names the grouping: `request` (the `requestName` of the run), `variant` (its
`variant.digest`), `model`, `provider`, `operation` (its `operationId`), or `tag:<key>`
(the value of its `tags` entry `<key>`; the key is not empty). Runs that have the same
value form one group. The runs without the value (no `requestName`, no `variant`, a
`null` model or provider, no `operationId`, no such tag) form one more group whose key
is `null`, written `-` in the table. The groups are ordered by key in ascending
code-unit order, the group without a key last.

For each group the summary holds:

- `runs`: the number of runs in the group;
- `failures` and `failureRate`: the runs whose `status` is not `success`, and their
  share of `runs`;
- `tokens.input`, `tokens.output`, `tokens.cacheRead` and `tokens.cacheWrite`, each
  with `sum` and `mean`: the usage members `inputTokens`, `outputTokens`,
  `cacheReadTokens` and `cacheWriteTokens` added over the runs that report the member
  (`0` when none does), and that sum divided by the number of those runs (`null` when
  none does; a run that does not report a member is not counted as `0`; the record of an
  `llm agent` run is left out of these values and of the two below, see after this list);
- `cost.sums`: the cost the provider reported, summed per currency over the runs whose
  cost source is `reported` (the currencies are never added together), and
  `cost.unknownRuns`: the number of runs whose cost source is `unknown`, whose cost is
  in no sum;
- `latencyMs.p50`, `latencyMs.p90` and `latencyMs.p99`: the nearest-rank percentiles of
  the `durationMs` of the runs, the value at rank `ceil(p * n / 100)` of the `n` sorted
  durations;
- `metrics`: one entry for each metric of which a signal was recorded for a run of the
  group, keyed by the metric name in ascending code-unit order, each `{ count, mean, min,
  max, runShare }`: `count` is the number of those signals (a run can have several), `mean`,
  `min` and `max` the arithmetic mean, the smallest and the largest of their values, and
  `runShare` the number of runs of the group with at least one such signal divided by the
  `runs` of the group. A group without signals has `metrics: {}`. The signals are read
  with the store's `readSignals` for every run the summary covers (after `--limit`); a
  store without `readSignals` has no signals, so every group has `metrics: {}`.

An `llm agent` run leaves one record for each of its rounds and one record of its own,
marked `aggregatesChildRuns`, whose usage and cost are the sums of its rounds (see
"Child runs of an agent run"). A summary counts the tokens and the cost of an agent run
once, from its round records: the marked record is left out of the token sums and means,
the cost sums and `cost.unknownRuns`. In everything else it is a run like any other: the
agent run's own record and each round record count in `runs`, `failures` (a round with
status `tool_calls_pending` is a failure) and the latency percentiles, and in `metrics`.
A selection (filters or `--limit`) that holds the agent run's own record without its
round records counts no tokens and no cost for that run; `--status tool_rounds_exhausted`
is such a selection, because the rounds of a run that stopped at its round limit have
status `tool_calls_pending`. The same holds for a group that holds the agent run's own
record and none of its round records. A record with a `parentRunId` that is not an agent
round, such as an evaluator run of `llm eval`, is counted like any other run.

`--format=json` prints the run-summary/v2 document (`schema`, `by` and `groups`; its
closed schema is `schemas/run-summary/v2/run-summary.schema.json`, and
`schemas/run-summary/v1/run-summary.schema.json`, the version without `metrics`, stays
in the repository for history and is no longer emitted); with no run it has no groups.
`--format=table` (the default) prints a header line (`KEY`, `RUNS`,
`FAILURES`, `FAILURE_RATE`, `INPUT_SUM`, `INPUT_MEAN`, `OUTPUT_SUM`, `OUTPUT_MEAN`,
`CACHE_READ_SUM`, `CACHE_READ_MEAN`, `CACHE_WRITE_SUM`, `CACHE_WRITE_MEAN`, `COST`,
`UNKNOWN_COST_RUNS`, `P50_MS`, `P90_MS`, `P99_MS`, `metrics`) and one line per group in
the order of the document; a number is written as in the document, a null value `-`, and
`COST` holds the currencies as `<currency>=<sum>` entries separated by commas (`-` when
none is reported). `metrics` holds, for each entry of the group's `metrics` in the order of
the document, `<name>:count=<n>,mean=<n>,min=<n>,max=<n>,runShare=<n>`, the entries
separated by semicolons (`-` for a group without metrics). With no run the table is the header line alone. Exit statuses: `0`
success; `1` when the store holds a line that is not a valid run record (the summary
of the valid runs is still printed, and a line on stderr names the file and the line
number of each invalid line), when the run store cannot be resolved (the JSON error
envelope on stderr with status `configuration_error`, code `CONFIGURATION_INVALID`,
and nothing on stdout), or when a signal of a summarized run cannot be read (the
envelope with status `configuration_error`, code `SOURCE_RESOLUTION_FAILED`, a message
that names the file and the line, and nothing on stdout); `2` for a usage error (the JSON error envelope with status
`input_invalid` and code `REQUEST_INVALID` on stderr, nothing on stdout): a missing
`--by`, a `--by` value that is not listed (`tag:` with an empty key included), an
unknown option, an option without a value, a repeated option other than `--tag`, a
`--format` value other than `table` and `json`, a filter or `--limit` value that
`llm runs` does not accept, and a further argument.

The summary is a library function: `summarizeRuns(records, by, signals?)` returns the
document for a list of run records and, optionally, the signals of those runs (a signal
whose `runId` names no run of the records is ignored; without signals every group has
`metrics: {}`), with `percentile(values, p)` (nearest rank, `null` for an
empty list) and `rate(count, total)` (`null` when `total` is `0`) that it uses.

### Reference consumer flow

[`samples/consumer-measurement.mjs`](samples/consumer-measurement.mjs) is the reference consumer flow: the
measurement loop a program that uses llm follows, working provider-free. It runs a request of its own request
directory, `samples/consumer-requests/`, with `completeRequest` and tags under two variants (two `settings.model` values)
and a scripted provider (`@mchandschuh/llm/testing`), records a consumer quality signal for the `runId` of each call with
`recordSignal`, selects the runs by their tag with `selectRuns`, and reads the per-variant summary with
`summarizeRuns(records, 'variant', signals)`, whose groups hold the `consumer.accepted` metric. It passes a run store
of its own, in a temporary directory that it removes at its end, to every call, so a standalone run writes nothing to the
configured run store, and it prints one JSON line `{ sample, ok, feature, assertions }`. `tests/samples.test.ts` runs
it.

### Exporting runs: `llm runs export`

`llm runs export` writes the runs of the configured run store, each followed by its
signals, as JSON lines that an external optimizer can read. It selects the runs with
the filter of `llm runs` (`selectRuns`) and, like `llm runs`, only reads the store that
`resolveRunStoreConfig()` selects: it appends no record or signal, creates no file or
directory under the store root (a root that does not exist holds no runs and stays
absent), changes no byte of a store file and starts no provider. The one file it
writes is the `--output` file.

```text
llm runs export [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>]
         [--operation <id>] [--tag key=value]... [--since <time>] [--until <time>] [--limit <n>]
         [--output <file>]
```

`export` directly after `runs` selects this command. The filter options take their
values and forms as they do for `llm runs` (see above) and are refused as it refuses
them; `--format` and `--metric` are not options of this command (as for `llm runs summary`, `--metric` is refused as an unknown option). `--output <file>` (or
`--output=<file>`, given once) writes the lines to that file instead of stdout,
replacing its content, and then nothing is written to stdout; the file is written only
once the arguments are valid and the store is resolved, so a usage or configuration
error creates none.

Each line is one envelope of the closed schema run-export/v1
([`schemas/run-export/v1/run-export.schema.json`](schemas/run-export/v1/run-export.schema.json),
`https://schemas.handschuh.dev/llm/run-export/v1`): a JSON object with `schema`
(that identifier) and `kind`, which is `run` or `signal`. An envelope of kind `run`
holds the run record exactly as the store holds it in `run` (a run-record/v1,
run-record/v2, run-record/v3, run-record/v4 or run-record/v5 document, `schemas/run-record/`; a v3 or v5 record carries the
`content` its request's data policy stored, exported as stored), and no `signal`; an envelope of kind
`signal` holds the signal exactly as the store holds it in `signal`
(`schemas/signal/v1/signal.schema.json`), and no `run`.

```json
{"schema":"https://schemas.handschuh.dev/llm/run-export/v1","kind":"run","run":{"schema":"https://schemas.handschuh.dev/llm/run-record/v1","runId":"3f8f6c1e-6a52-4c53-9d5e-2a1f6d7b8c90","...":"..."}}
{"schema":"https://schemas.handschuh.dev/llm/run-export/v1","kind":"signal","signal":{"schema":"https://schemas.handschuh.dev/llm/signal/v1","runId":"3f8f6c1e-6a52-4c53-9d5e-2a1f6d7b8c90","metric":"review.accepted","value":1,"...":"..."}}
```

The order is stable: runs by descending `startedAt`, runs that started at the same
instant by ascending run ID (compared as UTF-16 code units), whatever order the store
yields them in; `--limit <n>` keeps the first `n` runs of that order. Each run
envelope is directly followed by one envelope of kind `signal` for each signal the
store's `readSignals` returns for that run ID, in the order it returns them (the order
they were recorded); a store type that does not implement `readSignals` contributes run
envelopes alone. Two exports of an unchanged store with the same options are
byte-identical. When no run matches, nothing is written (an empty `--output` file).

Exit statuses: `0` success. `1` when the run store cannot be resolved (the JSON error
envelope on stderr with status `configuration_error`, code `CONFIGURATION_INVALID`,
phase `configuration`), when the `--output` file cannot be written (status
`configuration_error`, code `SOURCE_RESOLUTION_FAILED`, phase `source-resolution`, a
message that names the file; nothing on stdout), when the store holds a line that is
not a valid run record (a line on stderr names the file and the line number), or when
the signals of a run cannot be read (a line on stderr names the file and the line
number the store reports); the other runs and signals are still exported, and a run
whose signals cannot be read is exported without signal envelopes. `2` for a usage
error (the JSON error envelope with status `input_invalid` and code `REQUEST_INVALID`
on stderr, nothing on stdout, no `--output` file): an argument `llm runs` refuses,
`--format`, an `--output` without a value or given twice, and a further argument.

#### Proposing a variant from outside llm

llm contains no optimizer and no command that changes a variants file. An optimizer
outside llm reads the export (the runs of a request, with `--request <name>`, and
their signals) and proposes a variant by writing it into the request bundle's
`<request-name>.variants.json` itself, as configuration: a new entry under `variants`
of the file described in [Request variants](#request-variants), which conforms to
[`schemas/request-variants/v1/request-variants.schema.json`](schemas/request-variants/v1/request-variants.schema.json)
(or request-variants/v2 when the file declares a selection policy). The proposed
variant is then run with `llm req <request-name> --variant <variant>`, and the run
records of later exports carry its `variant.name` and `variant.digest`, so the
optimizer can compare it with the runs of the other variants through `--variant
<digest-or-name>` and the signals recorded for them.

### Reporting cache reuse: `llm runs cache-reuse`

`llm runs cache-reuse` reports, for each request and variant, the tokens the recorded runs read from the
provider's prompt cache against their input tokens. It computes the report from the run records as they are:
it writes nothing, creates no file or directory, starts no provider and changes no prompt.

```text
llm runs cache-reuse [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>]
         [--tag key=value]... [--since <time>] [--until <time>] [--limit <n>] [--export <file>] [--format=table|json]
```

`cache-reuse` directly after `runs` selects this command. The filter options select the runs as they do for
`llm runs` (see above), take the same values and forms and are refused as it refuses them; `--limit` counts
runs, not groups. `--metric`, `--parent` and `--operation` are not options of this command. Each option takes its value as the
next argument or after `=`, and every option but `--tag` may be given once.

The runs are grouped by the pair of their `requestName` and their `variant.digest`, each `null` for a run
without it. The groups are ordered by request and then by variant, each in ascending code-unit order with
`null` last. Each group holds:

- `request` and `variant`: the pair;
- `runs`: the number of runs of the group;
- `measuredRuns`: the runs whose record reports both `usage.inputTokens` and `usage.cacheReadTokens` and is not
  marked `aggregatesChildRuns` (the record of an `llm agent` run, whose counts are the sums of its rounds). A run
  whose record reports no cache read count is not measured, which is not the same as a run that read 0 tokens
  from the cache;
- `inputTokens` and `cacheReadTokens`: the two members added over the measured runs;
- `cacheReadPerInputToken`: `cacheReadTokens` divided by `inputTokens`, `null` when `inputTokens` is `0`.

The counts are the ones the run records hold, and llm does not convert the counts between providers. Whether a
provider's input tokens include its cache reads is the provider's, so the quotient is not a share of the prompt
and can be above `1`. A group can hold runs of several providers and models; `--provider` and `--model` keep
one.

`--format=table` (the default) prints a header line (`REQUEST`, `VARIANT`, `RUNS`, `MEASURED_RUNS`,
`INPUT_TOKENS`, `CACHE_READ_TOKENS`, `CACHE_READ_PER_INPUT_TOKEN`) and one line per group in that order, a
number written as in the document and a null value `-`; with no run it prints the header alone.
`--format=json` prints the cache-reuse/v1 document (`schema` and `groups`), whose closed schema is
[`schemas/cache-reuse/v1/cache-reuse.schema.json`](schemas/cache-reuse/v1/cache-reuse.schema.json).

To repeat a measurement away from the run store, export the runs and report on the file:

```text
llm runs export --output runs.jsonl
llm runs cache-reuse --export runs.jsonl
```

`--export <file>` (or `--export=<file>`, given once) takes the runs from a file that `llm runs export` wrote
(run-export/v1, see above) instead of the run store: the `run` of every envelope of kind `run`, while envelopes
of kind `signal` are skipped. The filter options apply to those runs as to the runs of a store, and the
configured run store is neither resolved nor read.

The report of an export equals the report of the store it was written from. This is so for an export written
without a filter option or `--limit`, while the store is unchanged: an export written with one holds only the
runs it selected, so its report covers only those. Even then the two reports can differ in two cases. With
`--limit` given to both and several runs that started at the same instant, the two can keep different ones of
those runs, because an export does not keep the order of the store. A relative time such as `24h` counts back
from the time of each command.

Exit statuses: `0` success. `1` when the store holds a line that is not a valid run record (reported on stderr
as `llm runs summary` reports it), or the export file holds a line that is not a run-export/v1 envelope (a line
on stderr names the file and the line number), and then the report of the other lines is still printed; when the
run store cannot be resolved (the JSON error envelope on stderr, `configuration_error`, `CONFIGURATION_INVALID`)
or the export file cannot be read (`configuration_error`, `SOURCE_RESOLUTION_FAILED`, a message that names the
file), and then nothing is printed on stdout. `2` for a usage error (the JSON error envelope with status
`input_invalid` and code `REQUEST_INVALID` on stderr, nothing on stdout).

## Evaluation sets: `llm eval`

A request bundle may ship fixed evaluation cases: the directory
`<request-name>.eval/` in its bundle directory, with one file `<case-id>.json` for
each case (the case ID is the file name without `.json`). Each file conforms to
[`schemas/eval-case/v1/eval-case.schema.json`](schemas/eval-case/v1/eval-case.schema.json)
and holds `schema` (`https://schemas.handschuh.dev/llm/eval-case/v1`), `parameters`
(an object: the request parameters of the case) and `grader`, one closed object of
three deterministic kinds:

```json
{
  "schema": "https://schemas.handschuh.dev/llm/eval-case/v1",
  "parameters": { "topic": "release notes" },
  "grader": { "type": "subset", "expected": { "title": "Release notes" } }
}
```

| Grader | Passes when the output, parsed as JSON, ... |
| --- | --- |
| `{ "type": "equals", "expected": <any JSON value> }` | equals `expected`: objects with the same member names in any order and equal members, arrays with equal elements in the same order, equal strings, numbers, booleans or null |
| `{ "type": "subset", "expected": <any JSON value> }` | holds every member of `expected` with a value that is a subset of it, when `expected` is an object (extra members are allowed at every level); any other `expected` is compared as `equals` does |
| `{ "type": "schema", "schema": <JSON Schema object> }` | satisfies the schema, validated with Ajv 2020 |

The grade of a case run is 1 when its grader passes and 0 otherwise. Content that
is null or not JSON fails every grader. Only `llm eval` reads the directory: loading,
listing, dry-running and completing a request ignore it, so a bundle behaves as
without it.

```text
llm eval <request> [--variant <v>]... [--case <id>]...
```

`llm eval` runs every chosen case against every chosen variant. The variants are
the `--variant` names in the order given; without `--variant`, the variant that the
request's variants file names as `default`, or the bundle as it is (row `default`)
when it has no variants file. The cases are the `--case` names, or every case of the
request, in ascending case-ID order. Each case run is one ordinary `completeRequest`
call with the case's `parameters` and that variant, made one after another, variant
by variant, and recorded in the configured run store as every call is. The run
records of the case runs of one invocation carry the same `evaluationId`, a new ID
for each invocation (the failed runs' records included), and no other record carries
it. After each case run that returns and has a deterministic grader, `llm eval` records one signal on its run ID
with the metric `eval.pass` (the grade, 0 or 1) and the source `deterministic`; a
case run that rejects counts as not passed and gets no `eval.pass` signal. Each
option takes its value as the next argument or after `=` and may be repeated.

On success it prints the line `evaluation <evaluation-id>` and a table with one row
per chosen variant in the order run:

```text
evaluation 5b1f6c3e-7d0a-4d52-9c1e-0d6f6a1b2c3d
variant  cases  passed  rate  tokens  cost     latency_ms
alt      2      1       0.50  240     0.75     1520
base     2      1       0.50  15      unknown  1310
```

The cells are the variant name; the number of its case runs; the number that
passed; passed divided by cases with two decimals; the sum of `usage.inputTokens`
and `usage.outputTokens` of its runs that returned; the sum of the reported costs
(`cost.source` `reported`) of those runs as a plain number without a currency, or
`unknown` when none reported one; and the mean `durationMs` of those runs, rounded,
or `-` when none returned. Exit status `0` when every chosen case ran, whatever
the grades: a failing case is not a harness error. A harness error exits `1`,
prints one JSON error object (`status` `configuration_error`, `errors` with `code`,
`phase` and `message`) on stderr and no table: a request that no configured request
directory holds or that has no case; a case file that is not JSON, does not validate
against the eval-case version it names (v1, or v2 with the evaluator grader) or has a
`schema` grader that cannot be compiled (the message names the file); an evaluator
request that is not held by a configured request directory or whose output schema does
not yield a numeric `score` (see "The evaluator grader"); a `--case` that names no case; a `--variant` the request does not
declare; each found before any provider call or run record; and a run record or
`eval.pass` signal that cannot be written, which stops the evaluation at that case.
A missing request name, a `--variant` or `--case` without a value and an unknown
option are usage errors (exit 2) that run nothing. `eval` as the first argument
always selects this command. The evaluation is not a library API and there is no
JSON report; read the records and signals from the run store.

### The evaluator grader

A case file may instead name
[`schemas/eval-case/v2/eval-case.schema.json`](schemas/eval-case/v2/eval-case.schema.json)
(`https://schemas.handschuh.dev/llm/eval-case/v2`). It has every member and the three
graders of eval-case/v1 with the same rules, and a fourth grader, `evaluator`: an LLM
judge that is itself a request. `llm eval` validates each case file against the version
its `schema` names, so eval-case/v1 case files are loaded and graded as before; a v1
case file with an evaluator grader does not validate.

```json
{
  "schema": "https://schemas.handschuh.dev/llm/eval-case/v2",
  "parameters": { "topic": "release notes" },
  "grader": {
    "type": "evaluator",
    "request": "judge",
    "parameters": {
      "subject": { "from": "case", "parameter": "topic" },
      "answer": { "from": "output" }
    }
  }
}
```

`request` is the name of a request bundle of the configured request directories, any
of them (located as `llm req` locates a request, so it may be in another directory than
the evaluated request). `parameters` maps the parameter names of the evaluator request
to where each value comes from: `{ "from": "case", "parameter": "<name>" }` is the
value of that member of the case's `parameters`, and `{ "from": "output" }` is the
content the evaluated case run returned, as a string.

The output schema of the evaluator request (the `<request-name>.outputSchema.json` it
runs with, or the one its default variant names, as loaded before parameter
substitution) must be an object schema that lists `score` in `required` and declares
`properties.score` with the type `number` or `integer`; when it declares
`properties.rationale`, its type must be `string`. `llm eval` checks this for the
evaluator of every case before any provider call or run record: an evaluator request
that no configured request directory holds, one without an output schema, and any
other output schema are a harness error, a `configuration_error` on stderr that names
the case file and the evaluator request (exit 1, no table, no run record).

After each case run whose case has an evaluator grader and that returns content,
`llm eval` makes one ordinary `completeRequest` call of the evaluator request, with its
default variant and the mapped parameters, before the next case run. It is recorded in
the same run store as every call is, and its run record carries `parentRunId`, the run
ID of the evaluated case run, and no `evaluationId`. When the evaluator returns a JSON
object whose `score` is a number, `llm eval` records one signal on the evaluated run
with the metric `eval.score`, that number as its value, the source `evaluator` and
`sourceId` the run ID of the evaluator run. The rationale is not stored and the signal
has no `note`. An evaluator call that rejects, or that returns anything else, records
no signal and does not stop the evaluation. A case run that rejects or returns null
content gets no evaluator run.

A case with an evaluator grader gets no `eval.pass` signal and counts as not passed in
the table, whose cells count the case runs only, so the evaluator runs add nothing to
the tokens, cost or latency. llm ships no evaluator request: write the judge as an
ordinary request bundle of your own.

## Scripted provider for tests: `@mchandschuh/llm/testing`

`@mchandschuh/llm/testing` is a second package subpath (built as `dist/testing.js`) whose main
export is `createScriptedProvider`, so that a consumer can test its own code with
`complete` or `completeRequest` and no real provider. It also exports versioned
request and response fixtures (see "Consumer fixtures and schema compatibility"). The scripted provider is
a fake: it calls no provider, starts no CLI and uses no network, and it adds no
usage, cost or model of its own. It is experimental (see "Library API").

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
one run record (see "Run records"). Pass your own `runStore` in a test, as
above, so that no record is written under the home directory.

- **Script forms.** `script` is an array of scripted responses, answered in order
  (the n-th call returns the n-th response), or a function of the request: it
  receives the `ProviderCompletionRequest` of each call and returns the response
  for that call (it may return a promise).
- **Scripted response.** All members are optional. `content` (default `null`),
  `toolCalls` (default `[]`), `decision` (default `stop`; `continue` makes `complete`
  run a tool round when the request enables tools and gives an invoker), `usage`,
  `cost` and `model`. The provider returns `content`, `toolCalls` and `decision`
  and a `report` (the provider report of "Run records") that holds exactly the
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
[`samples/scripted-provider.mjs`](samples/scripted-provider.mjs) is run by
`tests/samples.test.ts`.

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

The adapter test against both versions is [`samples/response-fixtures-adapter.mjs`](samples/response-fixtures-adapter.mjs):
it runs an adapter that accepts only the closed six-member `response/v1` shape and an adapter that reads each version
by its `schema` over every fixture, and `tests/samples.test.ts` runs it with the other samples (after `npm run build`).

## Budgets

Budgets limit spend by refusing a run before the provider is called. They are
declared in the member `budgets` of `config.json`, which is read from
`<working directory>/.config`, then `~/.llm`, then the directory `LLM_CONFIG`
names, like the `runStore` member; the layers merge member by member, each
later layer winning, so a later layer can change one limit of a budget declared
in an earlier one. `budgets` is an object whose members are named budgets:

```json
{
  "budgets": {
    "daily": { "period": "1d", "maxRuns": 200, "maxTokens": 2000000, "maxCostUsd": 5 },
    "summaries": { "request": "summarize", "period": "1h", "maxRuns": 20 },
    "cap": { "maxCallCostUsd": 0.5 }
  }
}
```

A budget without `request` is global and applies to every run: `complete`, every
chat turn, `completeRequest` and all the CLI completion commands. A budget with
`request` applies only to `completeRequest` calls for that request name, so to
`llm req` and `llm summarize` (request `summarize`), and counts only the runs
of that request. Its members are:

| Member | Value |
| --- | --- |
| `request` | A non-empty request name. |
| `period` | A positive integer followed by `h` (hours) or `d` (days), such as `1h`, `1d` or `30d`; the period ends now. Required with `maxRuns`, `maxTokens` or `maxCostUsd`. |
| `maxRuns` | The most runs in the period, a non-negative integer. |
| `maxTokens` | The most tokens in the period, a non-negative integer: the sum of `inputTokens`, `outputTokens`, `cacheReadTokens` and `cacheWriteTokens`. |
| `maxCostUsd` | The most cost in the period, a non-negative number of US dollars: the sum of the provider-reported USD costs. |
| `maxCallCostUsd` | The most one provider call may cost, a positive number of US dollars (see below). |

A budget sets at least one of the four limits and no other member. Without a
`budgets` member there are no budgets. A `budgets` value that breaks these
rules, or a `config.json` that cannot be read, makes the call fail before the
provider is validated or called: `complete` and chat turns return status
`configuration_error` with one `CONFIGURATION_INVALID` error that names
`budgets`, and `completeRequest` rejects with that code.

Before a run validates or calls the provider, the spend of each budget that
applies is computed from the run store the call appends its record to (the
`runStore` option, otherwise the configured store; see "The run store") over
the valid records whose `startedAt` lies in the period ending now. A refused
run (status `budget_exceeded`) is not counted. The run is refused when the runs
reach `maxRuns`, the tokens reach `maxTokens` or the cost reaches `maxCostUsd`
(spend at or over the limit, so `maxRuns` 0 refuses every run).
Runs of unknown cost count toward run and token limits only.
A record with `aggregatesChildRuns` (the record of an `llm agent` run) counts as
a run and adds no tokens and no cost: its child runs add them, once.
A cost is added only when the provider reported it in USD; llm estimates no
cost from tokens. The store is
read only when a budget with `maxRuns`, `maxTokens` or `maxCostUsd` applies, and
a store that does not exist yet holds no runs. A store that cannot be resolved
or read stops such a call before the provider (`CONFIGURATION_INVALID` or
`SOURCE_RESOLUTION_FAILED`), because the budget cannot be checked. Nothing locks
the store or reserves spend, so two processes that check a budget at the same
time may both start their runs.

A refused run makes no provider call. `complete` and chat turns return a
response/v3 with status `budget_exceeded`, `output` null and one
`BUDGET_EXCEEDED` error of phase `budget` whose message names the budget, its
period, the limit and the current spend; `completeRequest` rejects with an
`LlmFailure` of code `BUDGET_EXCEEDED` and that message. `llm <request.json>`,
`llm -p`, `llm -c` and `llm <prompt>` print the response on stderr and exit 1,
as they print every non-success response; `llm req` and `llm summarize` print
`{ "status": "budget_exceeded", "errors": [ { "code": "BUDGET_EXCEEDED", "phase": "budget", "message": "..." } ] }`
on stderr, print nothing on stdout and exit 1. The refusal is itself recorded
with status `budget_exceeded` and `errorCodes` `["BUDGET_EXCEEDED"]`.

Every provider request of a call to which budgets with `maxTokens` or
`maxCostUsd` apply carries `remainingBudget`, so that a provider can stop early:
`tokens` is the smallest `maxTokens` less token spend, and `costUsd` the smallest
`maxCostUsd` less cost spend. A run that made no provider call counts as zero
cost. Without a caller limit (below), `costUsd` is absent when a run counted
toward one of those cost budgets made a provider call and has no reported USD
cost, because what was spent is then not known. Both are taken when the call is
checked, so the attempts of one call see the same values.

`maxCallCostUsd` caps each provider call of the runs the budget applies to,
where the provider has a mechanism for it. The claude provider passes the
smaller of `maxCallCostUsd` (the smallest value of the budgets that apply) and
`remainingBudget.costUsd`, of those present, to the claude CLI as
`--max-budget-usd`, and passes no such argument when neither is present; what the
claude CLI does when a call reaches the cap is its own behavior. No other
provider has such a mechanism, so the openrouter provider sends nothing for
either. A budget with only
`maxCallCostUsd` needs no `period` and never refuses a run.

### A caller's limit for one call

`complete` and `completeRequest` take the option `remainingBudget`, for a caller
that enforces a limit of its own, such as a workflow engine with a limit for a
whole run: what that caller has left for this call. Its members are all
optional: `tokens` (a number), `costUsd` (a number of US dollars) and `deadline`
(a `Date`).

```js
const response = await complete(request, {
  remainingBudget: { tokens: 20000, costUsd: 0.5, deadline: new Date(Date.now() + 60_000) },
});
```

The smallest of the caller's limit and the configured budgets is sent to the
provider. For `tokens` and for `costUsd`, every provider request of the call
carries in `remainingBudget` the smaller of the caller's value and what is left
of the configured budgets, or the only one of the two that is known, and it
carries the caller's `deadline`. So with a caller limit, `remainingBudget` is
present also without a configured token or cost budget, and `costUsd` holds the
caller's value when what is left of a configured cost budget is not known.
`maxCallCostUsd` stays a member of its own. llm estimates no cost from tokens.
Of the built-in providers only the claude provider acts on these values, on
`costUsd`, as described above; none acts on `tokens` or `deadline`.

A caller limit that is used up refuses the call before the provider. It is used
up when `tokens` or `costUsd` is 0 or less, or `deadline` is not after the
current time, whatever the configured budgets leave. The call ends as a run that
a budget refuses does (status `budget_exceeded`, error `BUDGET_EXCEEDED` of
phase `budget`, recorded), and the message names the member of the caller's
limit instead of a budget, its period and its spend. A `remainingBudget` that
is not an object, a `tokens` or `costUsd` that is not a finite number, or a
`deadline` that is not a valid `Date`, refuses the call as invalid input:
`complete` returns status `input_invalid` with one `REQUEST_INVALID` error, and
`completeRequest` rejects with that code.

The limit is checked once, before the first provider request, so the attempts of
one call see the same values. llm does not stop a call in flight at the
deadline. A caller that has to end one passes `signal`, for example
`AbortSignal.timeout(60_000)`. Chat sessions, `llm agent`, `llm eval` and the
CLI take no caller limit.

`npm test` keeps the budgets of the developer's configuration out of the test
processes through `tests/support/budget-guard.ts`, which gives them a new empty
home and removes `LLM_CONFIG`.

## Library API

The package root (`import ... from '@mchandschuh/llm'`, built as `dist/index.js` and
`dist/index.d.ts`) is the library API. Every name it exports, values and types,
is in exactly one of two tiers, stable or experimental. A third tier, internal,
covers symbols that the root does not export. The separate `@mchandschuh/llm/testing`
subpath has a section of its own (see "Testing exports").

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
and `FixtureResponse`. The root does not export any of them. See "Scripted
provider for tests" and "Consumer fixtures and schema compatibility".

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

## Chat-session store API

The package exposes the complete session-store boundary through
`ChatSessionStoreFactory`; module-level persistence functions are intentionally
not exported:

```js
import { ChatSessionStoreFactory } from '@mchandschuh/llm';

const store = ChatSessionStoreFactory.createChatSessionStore({
  type: 'file',
  rootDirectory: '/var/tmp/llm/chat',
});

const session = await store.load('chat-1');
const ids = await store.query({ from: new Date('2026-01-01T00:00:00Z') });
```

`ChatSessionStore` provides `load`, `save`, and `query` operations. `query`
accepts inclusive `from` and `to` `Date` bounds and returns sorted chat IDs.
Custom implementations can be registered by name with
`ChatSessionStoreFactory.register(type, factory)`.

`load` returns a chat session (`schema` chat-session/v1) or an agent session of
`llm agent -c` (`schema` chat-session/v2, with an `agent` member holding the
workspace, tools and allowlist); tell them apart by `schema`. `save` writes the
kind of the session it is given, and `query` lists both.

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

## Workspace file tools

`createWorkspaceTools({ root, maxReadBytes?, allowCommands?, maxOutputBytes? })`
returns `{ tools, invoker }`: five tool definitions and a `ToolInvoker` that
performs them inside one directory, the workspace root. Pass both to a chat session or to `complete`:

```js
import { chatFactory, createWorkspaceTools } from '@mchandschuh/llm';

const { tools, invoker } = createWorkspaceTools({ root: '/path/to/workspace' });

const session = chatFactory.createSession({
  request: {
    schema: 'https://schemas.handschuh.dev/llm/request/v1',
    task: 'Fix the typo in notes.txt.',
    systemPrompt: 'Use the tools to read and change files.',
    toolOptions: { tools, autoInvoke: true, maxRounds: 8, maxCalls: 16 },
  },
  toolInvoker: invoker,
});

const turn = await session.sendUserMessage('Go.');
console.log(turn.response.status, turn.response.toolResults);
```

| Tool | Arguments | Result |
| --- | --- | --- |
| `read_file` | `path` | `{ content, truncated }` |
| `write_file` | `path`, `content` | `{ bytes }`, the size written |
| `list_directory` | `path` (`.` is the workspace root) | `{ entries: [{ name, type }] }` |
| `edit_file` | `path`, `oldText`, `newText` | `{ bytes }`, the new size of the file |
| `run_command` | `argv`, optional `timeoutMs` | `{ exitCode, stdout, stderr, timedOut, truncated }` |

- `root` must be an existing directory. A relative `root` is resolved against
  the working directory when the tools are created.
- `read_file` returns UTF-8 text of at most `maxReadBytes` bytes (a positive
  integer, 65536 when omitted) and sets `truncated` when `content` is not the
  whole file. A character that the cap would cut is left out. Bytes that are not
  UTF-8 are returned as U+FFFD, still within the cap.
- `write_file` creates or replaces a file. It does not create directories.
- `list_directory` sorts the entries by name. `type` is `file`, `directory` or
  `other`; a symbolic link is `other`.
- `edit_file` replaces exactly one occurrence of `oldText` with `newText` and
  keeps every other byte. When `oldText` is empty, does not occur, or occurs
  more than once (overlapping occurrences count), the call fails and the file is
  not changed.
- `run_command` runs `argv[0]` with the other elements as its arguments, passed
  literally: there is no shell, so nothing is expanded or split. It starts in
  the workspace root, with no input on stdin. `allowCommands` lists the
  executables that may run, and it is empty when omitted, so by default nothing
  runs. `argv[0]` must be exactly equal to an entry (a bare name such as `git`
  is found through `PATH`); a path to the same executable, a name that only
  contains an entry, and anything else is a tool error and nothing is started.
  An `argv` that is missing, empty or not an array of strings, a `timeoutMs`
  that is not an integer from 1 to 2147483647, and an executable that cannot be
  started are tool errors too.
- A command still running after `timeoutMs` milliseconds (60000 when omitted)
  is killed with SIGKILL together with the processes it started that stayed in
  its process group; the call returns at once with `timedOut: true` and
  `exitCode: null`, without waiting for a process that left the group and still
  holds the output. `stdout` and `stderr` hold at most the first
  `maxOutputBytes` bytes each (a positive integer, 65536 when omitted), a
  character the cap would cut is left out, and `truncated` is true when either
  stream was longer. The cap does not stop the command: it is read to its end
  and `exitCode` is its own. A non-zero exit is a result, not a tool error.
- `run_command` limits what runs and where it starts, and nothing more: only the
  working directory is the workspace root. An allowed command can reach any file
  or network the calling process can, and inherits its environment, so allow
  only executables that are safe to run with that authority.

Every `path` is resolved relative to the workspace root; an absolute path is
accepted when it is inside the root. A path that leaves the root is rejected and
nothing is performed: through `..`, as an absolute path elsewhere, or through a
symbolic link that resolves outside. A link whose target is missing or cannot be
resolved is rejected too; a link that resolves inside the root is followed. `..`
is applied to the path text before any link is looked up. The checks are made
when a call runs; they do not protect against another process that changes the
workspace at the same time, or against a hard link to a file outside it.

A tool error is a rejected `invoke` whose message names the tool and, for a file
tool, the path.
With `autoInvoke`, the model receives it as an error tool result. One invoker
runs its calls one at a time, in the order they are made, so parallel calls on
the same file do not overwrite each other. A running command therefore delays
the calls after it on the same invoker until it ends or times out.

## Agent: a bounded tool loop over a workspace

```text
llm agent <prompt> [--agent <name>] [--workspace <dir>] [--tools read,write,list,edit,run] [--allow-command <exe>]... [--system <file>] [--max-rounds <n>] [--format=full|raw]
llm agent -c <prompt> [--print-chat-id] [the options of llm agent]
llm agent --continue <prompt> [--max-rounds <n>] [--format=full|raw]
```

`llm agent` runs a model over the [workspace file tools](#workspace-file-tools)
in a loop. The prompt is the task. A round is one model reply, obtained by one
completion call (which retries a failed provider call as every completion does),
together with the tool calls the reply returns; the tool results go to the next
round. The model is offered exactly the selected tools and nothing else.

| Option | Meaning |
| --- | --- |
| `--agent <name>` | Run the [named agent](#named-agents) `<name>`: its definition supplies the options below that are not given. May be given once; cannot be given with `--continue`. |
| `--workspace <dir>` | The directory the tools are confined to. Default: the current directory. It must be an existing directory. |
| `--tools <list>` | Comma-separated `read` (`read_file`), `write` (`write_file`), `list` (`list_directory`), `edit` (`edit_file`) and `run` (`run_command`). Default: `read,list`, so a run is read-only unless you select more. |
| `--allow-command <exe>` | An executable that `run_command` may start; repeat the option for each one. `run` requires at least one, and without `run` the option has no effect. |
| `--system <file>` | The content of the file is the system prompt of every provider call. Without it a short built-in agent prompt is used. |
| `--max-rounds <n>` | The most rounds to run, a positive integer. Default: 20. |
| `--format=full\|raw` | `raw` (default) prints the final answer; `full` prints the agent-run/v1 document. |

A missing prompt, an unknown tool name, a `--max-rounds` that is not a positive
integer, a `run` without `--allow-command`, a `--workspace` that is not an
existing directory and a `--system` file that cannot be read are usage errors:
exit status 2, a JSON error object on stderr, and no provider call.

The loop stops in one of three ways, reported as `stopReason` of the
agent-run/v1 document:

| `stopReason` | When | Exit status | Output |
| --- | --- | --- | --- |
| `final_answer` | The model gave its final answer. | 0 | The answer on stdout with `--format=raw`; the document on stdout with `--format=full`. |
| `max_rounds` | `--max-rounds` rounds were made without a final answer. The tool calls of the last round are performed first. | 1 | The document on stderr, in both formats. |
| `error` | A failure ended the run, such as a provider call that failed on every attempt, or a model reply the tools were not offered for. | 1 | The document on stderr, in both formats. |

The agent-run/v1 document (`schemas/agent-run/v1/agent-run.schema.json`, a
closed schema) has seven members: `schema`, `runId` (a new string for every
run), `stopReason`, `rounds` (the model replies received), `toolCalls` (the tool
calls passed to the workspace tools, rejected ones included), `output` (the
final answer, otherwise null) and `errors` (`{ code, message }` entries of a
failure, otherwise empty).

A tool call that the tools reject, such as a path outside the workspace or a
command that is not allowed, does not end the run: the model receives it as an
error tool result in the next round. A library caller of `runAgentSession` or
`runAgent` can cancel a run with `signal`, which is passed to every completion
call and to the context of every tool invocation; the CLI takes no such option.
Without `-c` or `--continue`, an agent run
reads and writes no chat session and prints no chat ID. Every run appends records to
the run store (see "Child runs of an agent run"). `llm agent -h` prints the options.

#### Child runs of an agent run

`llm agent` records itself in the configured run store (the store `llm runs` reads; see
"The run store"). Each provider round, a round whose completion call failed included,
appends exactly one **child record** of
[`schemas/run-record/v4/run-record.schema.json`](schemas/run-record/v4/run-record.schema.json)
(run-record/v2 plus `toolCallDetails`), and the run then appends one record of its own,
a [`run-record/v5`](schemas/run-record/v5/run-record.schema.json) document with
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
  document's `toolCalls`, and `startedAt` and `durationMs` cover the whole run.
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
is read from, see [Dynamic requests](#dynamic-requests)):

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
`agentDirectories`, and an invalid definition (no front matter, or front matter
that cannot be read or does not satisfy the schema; the message names the file).

`llm agent -h` documents `--agent` and lists the available agents, one line each
with the name and the `description`, in name order. An agent whose name is in
more than one directory, or whose definition is invalid, is not listed as
available: the help lists them separately, without a description. Whatever the
state of the configuration, the help prints the usage and exits 0, with a line
that says why no agents are listed.

`--agent` also works with `-c`, which saves the session as it does for any run,
but not with `--continue`, which is a usage error: a continued session uses the
workspace, tools and allowlist it stored and the provider settings of a run
without `--agent`, and its run records have no `requestName`.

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
