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

This skill describes the implementation in the repository checkout. The canonical
skill document is the repository file; the global skills-directory copy should
remain a symlink to it.

Use this tool for one bounded, provider-backed completion when the result should
be plain text or validated against a JSON Schema. Prefer an injected provider in
tests and local deterministic workflows. Do not use it as an unrestricted shell,
file-reading, or credential-storage mechanism.

## Runtime and project commands

- Node.js `>=22` is required.
- The package uses native ESM and TypeScript.
- npm is the repository package manager; `package-lock.json` is authoritative.
- Build output is generated in `dist/` and dependencies are in `node_modules/`;
  both are ignored by Git.

```bash
npm ci
npm run typecheck
npm test
npm run build
```

The installer performs the complete clone-checkout setup, including the user-local
npm link and skill-directory links:

```bash
git clone https://github.com/mchandschuh/llm.git
cd llm
./scripts/install_agent_skill.mjs /path/to/agent-skills
```

Before `npm link` changes the npm prefix (`$HOME/.local` by default), the
installer refuses when the package or command path under the prefix
(`<prefix>/lib/node_modules/@mchandschuh/llm` and `<prefix>/bin/llm`), or a link under
`<agent-skills>/llm/`, belongs to something other than this checkout, or when
`<agent-skills>/llm` exists and is not a directory. The error names each such
path, and a refused run changes nothing under the prefix. A rerun from the same
checkout is accepted. To switch to another checkout, move or remove the named
paths and run that checkout's installer.

The installed command is available as `llm` when `$HOME/.local/bin` is on `PATH`.
Build before invoking the linked command, because `bin/cli.js` loads compiled
modules from `dist/`.

## CLI usage

```text
llm <request.json>
llm --config <request.json>
llm --help
llm --version
```

The request path is resolved relative to the current working directory. The
`--config` form requires exactly one path argument. A request produces one JSON
response envelope on stdout. Help and version exit successfully without
initializing the provider.

The CLI also provides stateless prompt and process-per-turn persistent chat:

```text
llm -p <prompt> [--format=full|raw]
llm --prompt <prompt> [--format=full|raw]
llm -c <prompt> [--format=full|raw] [--print-chat-id]
llm -c --chat-id <id> <prompt> [--format=full|raw] [--print-chat-id]
llm <prompt> [--format=full|raw]  # continue the active LLM_CHAT_ID session
```

Successful completions use `raw` by default. `--format=raw` prints exactly the
model's completion text; `--format=full` prints the versioned response/v3 envelope
with status, output, counters, errors, and the run fields (`runId`, `provider`,
`model`, `startedAt`, `durationMs`, `usage`, and `cost`). Both formats print
errors as JSON, so error output is always deserializable. The legacy `--json`
selector is not supported.

`-p/--prompt` performs exactly one completion and never reads, writes, resumes,
or depends on chat-session persistence or `LLM_CHAT_ID`. Every `-c <prompt>`
starts a fresh session. An omitted `--chat-id` generates a safe ID; an explicit
`--chat-id` only selects the fresh session's destination and never resumes old
state. Persisted state is validated provider-neutral JSON under
`/tmp/.llm/chat/{chat-id}.json`; existing contents for a fresh explicit ID are
replaced after the turn.

Only a subsequent separate bare `llm <prompt>` invocation rehydrates state,
using the active `LLM_CHAT_ID`. Because a child process cannot mutate its parent
shell, use the documented export-only handoff:

```bash
eval "$(llm -c 'Start a conversation.' --print-chat-id 2>/dev/null)"
llm 'Continue using the active chat.'
```

When `--print-chat-id` is used, stdout contains only the export statement and
model/debug output is routed to stderr. Each invocation accepts one prompt and
exits. There is intentionally no REPL, interactive chat loop, long-lived
process, TTY/readline requirement, stdin-driven message loop, slash-command
exit interface, or promptless chat start.

Every completion command (`llm <request.json>`, `llm -p`, `llm <prompt>`,
`llm -c`, `llm req` and `llm summarize`) appends one run record per call, a
failed call included, to the run store, and accepts the repeatable
`--tag key=value` (the value is split at its first `=`; a value without `=`, an
empty key and a repeated key are usage errors, exit 2, that append no record).
See "Run records" below.

### Listing runs

```text
llm runs [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>] [--operation <id>] [--tag key=value]... [--metric <name>[<op><value>]] [--since <time>] [--until <time>] [--limit <n>] [--format=table|jsonl]
llm runs show <run-id>
llm runs export [the filter options of llm runs] [--output <file>]  # see "Exporting runs"
llm runs cache-reuse [the filter options of llm runs but --operation] [--export <file>] [--format=table|json]  # see "Reporting cache reuse"
llm runs -h
```

`llm runs` lists the runs of the configured run store, newest first, and
`llm runs show <run-id>` prints one record, its child runs and its signals. Both only read the store
(`LLM_RUN_STORE_ROOT` and the `runStore` configuration select it): they write no
record, create no file or directory and start no provider; a store root that does
not exist holds no runs. `runs` as the first argument selects this command, so it
is not a bare prompt that continues the `LLM_CHAT_ID` session. Each option takes its
value as the next argument or after `=`, and every option but `--tag` may be given
once. A run is listed when it matches every given option: `--request` (its
`requestName`), `--variant` (its `variant.digest` or `variant.name`), `--model`,
`--provider`, `--status`, `--operation <id>` (its `operationId`, see below), `--tag key=value` (repeatable, split at the first `=`,
every pair must match), `--metric <name>[<op><value>]` (see below), `--since` and
`--until` (its `startedAt`, both ends inclusive) and `--limit` (only the `n` newest, a
positive integer). A run without
the member an option names matches no filter on it. A time is an ISO 8601 date or
timestamp (UTC without an offset) or a duration back from now: a positive integer
and one unit of `s`, `m`, `h`, `d` or `w`, such as `24h` or `7d`.

`--operation <id>` (or `--operation=<id>`) selects the runs of one operation: those whose
record carries that `operationId`, the caller's option of `complete` and `completeRequest`
(see "Following a call"). A record without `operationId` is never selected, and an
`--operation` without a value or given twice is a usage error. `llm runs summary` and
`llm runs export` take it too, and the `RunFilter` member `operationId` of `selectRuns` does
the same. `llm agent`, `runAgent` and `runAgentSession` record no `operationId`, so
`--operation` selects none of their runs. An agent run is totalled once under an operation
only when its own record and its round records carry that `operationId`.

`--metric <name>[<op><value>]` keeps the runs that have a signal of the metric `<name>` and,
with an operator and a value, a signal whose `value` satisfies `signal.value <op> value`:
`<op>` is one of `=`, `!=`, `<`, `<=`, `>` and `>=`, and `<value>` is a JSON number
(`--metric review.score`, `--metric 'review.score>=0.5'`; quote a value with `<`, `>` or `!`
in a shell). A run matches when one of its signals of the metric satisfies the comparison,
and `--limit` applies after `--metric`, to the runs it leaves. `--metric` may be given once
(`llm runs summary` does not take it); a malformed or repeated value is a usage error. A
store that does not implement `readSignals` has no signals, so `--metric` keeps no run.

`llm runs show <run-id>` prints the record as one line of JSON, then the record of every child
run (every run whose `parentRunId` is that run ID, oldest `startedAt` first, one JSON line each,
one level deep), and then each signal recorded for the run (signal/v1 documents, one JSON line
each, in the order they were recorded); a run without child runs and signals prints its record
alone, as does a store without `readSignals`. `llm runs --parent <run-id>` (or `--parent=<run-id>`)
selects the child runs of a run with the other options: a record without `parentRunId` is never
selected, and a `--parent` without a value or given twice is a usage error. The `RunFilter` member
`parentRunId` of `selectRuns` does the same.

`--format=table` (default) prints a header line and one line per run (run ID,
start time, status, request, provider, model and duration in milliseconds, a
missing value as `-`); `--format=jsonl` prints each record as stored, one JSON
object per line. Exit statuses: `0` success; `1` when the store holds an invalid
line (the valid runs are listed and stderr names the file and line number of each
invalid line), when `show` finds no record with the ID (JSON error envelope
`input_invalid`, `REQUEST_INVALID`; an invalid line that holds the ID gives
`configuration_error`, `SOURCE_RESOLUTION_FAILED`), when a signal that `show` or `--metric`
reads cannot be read (a line of the signal file that holds the run's ID and is not a valid
signal: the same `configuration_error` envelope, a message that names the file and line, and
nothing on stdout, not even the record), or when the store cannot be resolved
(`configuration_error`, `CONFIGURATION_INVALID`); `2` for a usage error (JSON error envelope
on stderr, nothing on stdout).

Quality is recorded after the run, by the run ID that a call returned:

```text
llm feedback <run-id> --metric <name> --value <number> [--source consumer|person] [--note <text>]
```

It appends a signal (`schemas/signal/v1/signal.schema.json`) to the run store and
prints the stored signal as one JSON object (exit 0). An unknown run ID prints
the JSON error object (`input_invalid`, `REQUEST_INVALID`, a message with the run
ID) on stderr and exits 1; a missing run ID, a missing or repeated `--metric` or
`--value`, a `--value` that is not a number, a `--source` other than `consumer`
and `person`, an empty value and an unknown option exit 2. Nothing is written on
a failure. See "Quality signals" below.

### Summarizing runs

```text
llm runs summary --by request|variant|model|provider|operation|tag:<key> [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>] [--operation <id>] [--tag key=value]... [--since <time>] [--until <time>] [--limit <n>] [--format=table|json]
```

`llm runs summary` groups the runs that the filter of `llm runs` selects and prints a
summary of each group. It reads the configured run store only (it writes no record,
creates no file or directory and starts no provider; a root that does not exist holds
no runs). `summary` directly after `runs` selects it, `--by` is required, each option
takes its value as the next argument or after `=`, every option but `--tag` may be
given once, and the filter options and `--limit` (the `n` newest runs) take the values
and forms they take for `llm runs`.

`--by` groups by `request` (the `requestName`), `variant` (the `variant.digest`),
`model`, `provider`, `operation` (the `operationId`) or `tag:<key>` (the value of that
tag). The runs without the value
form one group with the key `null` (`-` in the table), listed last; the other groups
are ordered by key in ascending code-unit order. Each group holds `runs`; `failures`
(runs whose `status` is not `success`) and `failureRate`; `tokens` `input`, `output`,
`cacheRead` and `cacheWrite`, each `{ sum, mean }`, added and averaged over the runs
that report the member (`mean` is `null` when none does); `cost` `{ sums, unknownRuns }`,
the reported cost summed per currency over the runs whose cost source is `reported`
and the number of runs of unknown cost; and `latencyMs` `{ p50, p90, p99 }`, nearest-rank
percentiles of the run durations (the value at rank `ceil(p * n / 100)`); and `metrics`, one
entry for each metric of which a signal was recorded for a run of the group, keyed by the
metric name in ascending code-unit order, each `{ count, mean, min, max, runShare }`: the number
of those signals, their arithmetic mean, smallest and largest value, and the runs of the group
with at least one such signal divided by its `runs` (`metrics: {}` without signals). The signals
of every summarized run (after `--limit`) are read with the store's `readSignals`; a store
without it has no signals.

The tokens and the cost of an `llm agent` run are counted once, from its round records: the
agent run's own record, marked `aggregatesChildRuns` (its `usage` and `cost` are the sums of
its rounds), is left out of the token sums and means, the cost sums and `cost.unknownRuns`.
That record and each round record count in `runs`, `failures` (a `tool_calls_pending` round is
a failure), the latency percentiles and `metrics`. A selection (filters or `--limit`) that
holds the agent run's own record without its round records counts no tokens and no cost for
that run (`--status tool_rounds_exhausted` is one, as the rounds of such a run have status
`tool_calls_pending`), and so does a group that holds that record and none of its rounds.
A record with a `parentRunId` that is not an agent round, such as an evaluator run of
`llm eval`, is counted like any other run.

`--format=json` prints the run-summary/v2 document (`schemas/run-summary/v2/run-summary.schema.json`;
run-summary/v1, without `metrics`, stays in `schemas/run-summary/v1/` for history and is no
longer emitted); `--format=table` (default) prints a header line (the last column is `metrics`)
and one line per group in the order of the document (a null value as `-`, the cost as
`<currency>=<sum>` entries joined by commas, `metrics` as `<name>:count=<n>,mean=<n>,min=<n>,max=<n>,runShare=<n>`
entries joined by semicolons, `-` without metrics), and the header line alone when no run is selected. Exit statuses: `0` success;
`1` when the store holds an invalid line (the summary of the valid runs is still
printed and stderr names the file and line number of each invalid line), when a signal of a
summarized run cannot be read (`configuration_error`, `SOURCE_RESOLUTION_FAILED`, nothing on
stdout) or when the store cannot be resolved (`configuration_error`, `CONFIGURATION_INVALID`);
`2` for a usage error (JSON error envelope on stderr, nothing on stdout): a missing or unlisted
`--by` value, an unknown or repeated option, an invalid `--format`, filter or `--limit`
value, or a further argument.

### Reporting cache reuse

```text
llm runs cache-reuse [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>] [--tag key=value]... [--since <time>] [--until <time>] [--limit <n>] [--export <file>] [--format=table|json]
```

`llm runs cache-reuse` reports cache reads against input tokens per request and variant digest of the runs that
the filter of `llm runs` selects. It only reads and changes no prompt. Each group holds `request`, `variant`
(both `null` for a run without them), `runs`, `measuredRuns` (the runs that report both `usage.inputTokens` and
`usage.cacheReadTokens`, without the `aggregatesChildRuns` record of an `llm agent` run), `inputTokens` and
`cacheReadTokens` (their sums over the measured runs) and `cacheReadPerInputToken` (`null` when `inputTokens`
is `0`). llm does not convert the counts between providers, so the quotient is not a share of the prompt and can
be above `1`. `--format=json` prints cache-reuse/v1 (`schemas/cache-reuse/v1/cache-reuse.schema.json`), the
default is a table.

`--export <file>` takes the runs from a file that `llm runs export` wrote instead of the run store, which is then
neither resolved nor read; `llm runs export --output runs.jsonl` followed by
`llm runs cache-reuse --export runs.jsonl` repeats the measurement. An export written with a filter or `--limit`
holds only the selected runs. Exit statuses: `0` success; `1` for a store or export line that cannot be used (the
report of the others is printed) or a run store or export file that cannot be resolved or read; `2` for a usage
error.

### Pruning runs

```text
llm runs prune [--older-than <duration>] [--dry-run]
```

`llm runs prune` is the one command that removes data from the run store: it removes
every run record whose `startedAt` and every signal whose `recordedAt` lies before the
cutoff, the time of the command minus a duration, and keeps everything else (lines that
are not valid records or signals too). `--older-than <duration>` (or `--older-than=<duration>`)
is a positive integer and one unit of `s`, `m`, `h`, `d` or `w`, for example `30d`; without
it the command uses the configured retention, `runStore.retention` in `config.json` (the
layers of `resolveRunStoreConfig()`, a duration of the same form), and `--older-than` wins.
`--dry-run` removes nothing. One line is printed on stdout, `Removed <n> run records and <m>
signals older than <cutoff>.` or, with `--dry-run`, `Would remove <n> run records and <m>
signals older than <cutoff>.`, the cutoff an ISO 8601 UTC timestamp. Exit statuses: `0`
success; `1` for a store that cannot be resolved or does not implement the optional
`RunStore` method `prune`, or a `retention` that is not a duration (`configuration_error`,
`CONFIGURATION_INVALID`); `2` for a usage error (JSON error envelope on stderr, nothing on
stdout): a bad `--older-than`, a repeated or unknown option, a further argument, or no
duration at all. No failure changes a file; nothing else ever removes a record or a signal.

### Exporting runs

```text
llm runs export [--request <name>] [--variant <digest-or-name>] [--model <m>] [--provider <p>] [--status <s>] [--operation <id>] [--tag key=value]... [--since <time>] [--until <time>] [--limit <n>] [--output <file>]
```

`llm runs export` writes the runs that the filter of `llm runs` selects, each followed
by its signals, as JSON lines, to stdout or to the `--output` file (`--output=<file>`
too; replaces the file's content, then nothing goes to stdout). `export` directly after
`runs` selects it; the filter options and `--limit` take the values and forms they take
for `llm runs`, and `--format` and `--metric` are not options. It only reads the configured run store
(it writes no record or signal, creates no file or directory under the store root and
starts no provider; a root that does not exist exports nothing and stays absent); the
only file it writes is the `--output` file.

Each line is a run-export/v1 envelope (`schemas/run-export/v1/run-export.schema.json`):
`schema`, `kind` (`run` or `signal`) and, for kind `run`, `run` (the run record as
stored, run-record/v1, v2, v3, v4 or v5, v3 and v5 with the `content` its data policy stored) or, for kind `signal`, `signal` (the signal as stored,
signal/v1), never both. The order is stable: runs by descending `startedAt`, equal
`startedAt` by ascending run ID, `--limit` keeping the first `n` runs of that order;
each run envelope is directly followed by the envelopes of its signals in the order
they were recorded (none for a store without signal methods). Repeated exports of an
unchanged store are byte-identical; nothing is written when no run matches. Exit
statuses: `0` success; `1` when the store cannot be resolved (`configuration_error`,
`CONFIGURATION_INVALID`), when the `--output` file cannot be written
(`configuration_error`, `SOURCE_RESOLUTION_FAILED`, the message names the file), or when
a store line is not a valid run record or the signals of a run cannot be read (stderr
names the file and line number; everything else is still exported); `2` for a usage
error (JSON error envelope on stderr, nothing on stdout, no `--output` file).

llm has no optimizer: an optimizer outside llm that reads the export proposes a variant
by writing it into the request bundle's `<request-name>.variants.json`
(`schemas/request-variants/v1/request-variants.schema.json`) as configuration, which
`llm req <request-name> --variant <variant>` runs and whose `variant.name` and
`variant.digest` later exports carry.

### Dynamic requests

```text
llm req <request-name> [--parameters <json>] [--p-<path> <value>] [--format=full|raw] [--variant <variant>] [--debug] [--dry-run]
llm req <request-name> -h|--help
llm req -h|--help
llm variant promote <request-name> <variant>
llm summarize --path <path> [--provider <provider>] [--model <model>] [--thinking <thinking>] [--format=full|raw]
llm summarize --content <text> [--provider <provider>] [--model <model>] [--thinking <thinking>] [--format=full|raw]
```

Run `llm req -h` to list the available requests, and `llm req <request-name> -h`
to see a request's parameters, how to set each one with `--p-<path> <value>`, its
defaults and constraints, and annotations such as file bindings, before invoking
it. Help is provider-free and exits 1 with a `configuration_error` entry for an
unknown or invalid request.

`llm req <request-name> --dry-run [params]` resolves the request without calling
the provider, prints the resolved variant with its digest as JSON
(`schemas/variant/v1/variant.schema.json`, or, for a request that has a task
schema, `schemas/variant/v3/variant.schema.json`), and exits 0. Parameter validation
still runs and fails as in a run. The files that file parameters name are not
read. The variant is `promptTemplate`, `systemPrompt`, and `outputSchema`
before parameter substitution, `provider`, `model`, `thinking`, `tools`, and
`limits`, and, for a request that has a task schema, `taskSchema`, the parsed
`<name>.taskSchema.json` before substitution; parameter values are not part of
it. The digest of a request without a task schema is unchanged by that member,
while the digest of a request with one differs from the one llm computed before
it was a member, so its run records stored before and after carry different
digests. See `README.md` for the canonicalization.

The prompt text and the system prompt text of a request bundle are sent as text
and are never read as a file reference, also when such a text is the path of a
file or looks like a path. A request given to `complete` keeps source
resolution for its `task` and `systemPrompt` strings (see "Request fields").

A request bundle may declare named variants in `<request-name>.variants.json`
(`schemas/request-variants/v1/request-variants.schema.json`): `schema`,
`default` (the name of one declared variant) and `variants`, keyed by name.
Each variant may override `promptFile`, `systemPromptFile` and `outputSchemaFile`
(files directly in the bundle directory, used in place of the prompt or task,
system prompt and output schema assets), `provider`, `model`, `thinking`,
`tools` and `limits` (`maxFailedAttempts`, `maxIterations`, `maxToolRounds`,
`maxToolCalls`); an omitted member keeps the bundle's value, and the caller's
explicit settings still win over the variant. `--variant <variant>` (or
`variant` in `CompleteRequestOptions`) chooses one; without it the `default`
variant is used. An unknown name, any name for a bundle without a variants
file, an invalid variants file, or a chosen variant whose file cannot be loaded
is a `configuration_error` (`CONFIGURATION_INVALID`) before any provider call;
the message names the declared variants. `--variant` without a value exits 2.
For a bundle with a variants file and no task schema `--dry-run` prints a
variant/v2 document (`schemas/variant/v2/variant.schema.json`): variant/v1 plus
`name`, the chosen variant's name, which is not part of the digest. A bundle
without a variants file is unchanged. A bundle that has a task schema prints a
variant/v3 document in both cases, with `name` when it has a variants file.

A variants file may declare a selection `policy` for the case where no variant is
chosen (`schemas/request-variants/v2/request-variants.schema.json`: request-variants/v1
plus the required `policy`): `{ "type": "fixed" }` selects `default` (as a
request-variants/v1 file does), and `{ "type": "split", "weights": { "<variant>": <integer weight> } }`
selects one named variant at random with a probability proportional to its
weight, drawing a new seed per call; a variant of weight 0 is never selected by
the policy. An explicit `--variant` always wins. A `split` that names an
undeclared variant, has only weights of 0, or a v2 file without `policy` is a
`configuration_error` before any provider call. For a bundle with a variants
file the run record is a run-record/v2 document
(`schemas/run-record/v2/run-record.schema.json`) whose `variant.selection`
(`explicit`, `fixed` or `split`) notes how `variant.name` was chosen; every other
record is run-record/v1, and the run store accepts both.

`llm variant promote <request-name> <variant>` makes a variant the default: it
rewrites the variants file (`default` becomes the variant, a `split` policy is
reset to `fixed`, a request-variants/v1 file stays v1) and prints a
variant-promotion/v1 document
(`schemas/variant-promotion/v1/variant-promotion.schema.json`) with `request`
and `before` and `after`, each `{ name, digest }`, the digests being those of
`llm req <request-name> --dry-run --variant <name>`. It takes no parameters,
does not read or write the run store, and changes no variant digest. A failure
exits 1 with a `configuration_error` and leaves the file unchanged; a missing
or extra argument exits 2.

`llm req` loads `<request-name>/` from the configured request directories in the
layered `config.json`: `requestsDirectory` (one absolute path) and
`requestDirectories` (an array of absolute paths), either or both. It searches
`requestsDirectory` first, then `requestDirectories` in array order, and searches
entries that resolve to the same directory once. A name that exists in more than
one directory is ambiguous: `llm req <request-name>` exits 1 with a
`configuration_error` naming every matching directory, and `llm req -h` lists it
under "Duplicate requests". A malformed entry is reported by key or index, such
as `requestDirectories[1]`. Parameters come from `--parameters` and
`--p-<path> <value>` assignments and are validated against
`<request-name>.parameters.schema.json`. A parameter whose schema declares
`x-llm-req-parameter.file` becomes a file under `<files>`. For example,
`llm req summarize --p-path notes.md` or `--p-content <text>`. Unprefixed
schema-parameter options such as `--path` are rejected on `llm req` with a
`--p-` suggestion. A schema node may declare
`x-llm-req-parameter.validation.function`, an inline synchronous JavaScript
function `(value, context) => true | false | 'failure message' | { valid, errors }`.
Each entry in `errors` is `{ message, path?, remediation? }`. When `llm req`
fails validation, read each error entry's `parameterPath` and `remediation`
to correct the named parameter and retry. Library callers receive a
`ParameterValidationFailure` with the same `issues`. It runs
before file materialization and provider use, and its context includes the
resolved parameters and read-only `fs` helpers. Request bundles that declare
validators are trusted code. `llm summarize` is a compatibility form for
`llm req summarize`. See `requests/README.md` for the full request-bundle
contract.

#### Naming requests

All configured request directories share one namespace, and a name in two
directories is an error. When you add a request to a repository's request
directory, prefix its name with the owning repository name, followed by a
hyphen. For example, the sdlc repository's request that expands a work item is
`sdlc-work-item-expand`, not `work-item-expand`. Leave a name unprefixed only
when the request's purpose is truly general and not tied to one repository,
such as `summarize`. If a repository cannot use its own name, choose another
unique prefix and use it for all of that repository's requests.

### Chat-session store configuration

The process-per-turn chat mode uses `ChatSessionStoreFactory` and supports two
built-in store types:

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
variables override the layered JSON settings. Library consumers can create a
store directly with `ChatSessionStoreFactory.createChatSessionStore({ type })`.
The public `ChatSessionStore` interface has `load`, `save`, and inclusive
time-range `query` methods; persistence is not exposed through module-level
functions.

Exit codes:

- `0`: help, version, or a completion with `status: "success"`.
- `1`: an unreadable/malformed request or any non-success completion status.
- `2`: invalid CLI argument shape.

The minimal request is:

```json
{
  "schema": "https://schemas.handschuh.dev/llm/request/v1",
  "task": "Summarize the current work item.",
  "systemPrompt": "Return a concise plain-text summary."
}
```

The complete request contract is
`./schemas/request/v1/request.schema.json`. Requests are closed objects: unknown
properties are rejected.

## Run records

Every `complete` call, chat turn, `completeRequest` call and CLI completion
command appends one run record to the run store, whatever its outcome (a call
that `completeRequest` rejects included). `--help`, `--version`,
`llm req <name> --dry-run` and usage errors append nothing. A record conforms to
`schemas/run-record/v1/run-record.schema.json` and holds the identity of the run
(`runId`, `tags`, and the optional `requestName`, `requestDirectory`, `variant`
(`digest`, and `name` for a bundle with a variants file; see "Dynamic requests"),
`parentRunId`, `evaluationId`; `parentRunId` is set for the rounds of `llm agent` and the evaluator runs of `llm eval`), `inputDigest` (a SHA-256 over the parameters and
the name and content digest of each file; `null` when the inputs were not
resolved), the execution (`provider`, `model`, `attempts`, `failedAttempts`,
`correctionRetries`, `toolRounds`, `toolCalls`, `stopReason`, `startedAt`,
`durationMs`), `usage` and `cost` as in response/v3, and the outcome (`status`,
`schemaValid`, `errorCodes`). Without a data policy it stores digests, never parameter
values, prompts, messages, file content, output or credentials.

A request's data policy decides whether the records of its runs (`completeRequest`,
`llm req`, `llm summarize`; never `complete`, chat turns or `llm -p`) hold content: `dataPolicy`
in `<request-name>.defaults.json` is `{ "storeContent": "none|inputs|outputs|all", "redact": ["<parameter name>"] }`,
and the member `dataPolicies` of `config.json` (the layers of `resolveRunStoreConfig()`, a later
layer winning) maps a request name to the same shape and wins over the bundle: its `storeContent`
replaces the bundle's, and the names in the bundle's `redact` stay redacted beside its own.
`none` (the default) keeps the record as it is (run-record/v1, or v2 with a named variant);
`inputs` adds `content.parameters`, the constructed parameters without the `redact` names (never
stored, whatever their value; `inputDigest` still covers them); `outputs` adds `content.output`,
the returned content; `all` adds both. A record with content is a run-record/v3 document
(`schemas/run-record/v3/run-record.schema.json`: run-record/v2 plus `content`), which the `jsonl`
store stores and reads beside v1 and v2. An invalid policy rejects with `CONFIGURATION_INVALID`
before any provider call, and the policy is not a variant input.

The store is a `RunStore` (`append`, `read(runId)`, `iterate(range)`), created by
`RunStoreFactory` from the configuration that `resolveRunStoreConfig()` returns:
the `runStore` member (`type`, `rootDirectory`) of `config.json` in
`<working directory>/.config`, `~/.llm` and the `LLM_CONFIG` directory, then the
variables `LLM_RUN_STORE` and `LLM_RUN_STORE_ROOT` (an absolute directory),
which win; `runStore.retention` is the default duration of `llm runs prune`. The default `jsonl` store appends JSON lines to one file per UTC day
under `~/.llm/runs`; records are never edited, are validated when read against the run-record
version they name (v1, v2, v3, v4 or v5), and an invalid line is reported with its file and line number,
not skipped. Only `llm runs prune` (see "Pruning runs") removes records and signals, through the
optional `RunStore` method `prune(cutoff, options)`.

A store that cannot be resolved or written does not lose the result: the call
returns it and adds one error to `errors` (`CONFIGURATION_INVALID` for an
unresolvable store, `SOURCE_RESOLUTION_FAILED` for a failed append), which
`completeRequest` returns in its `errors` member (empty when the record and its
signals were written). Attach tags with `CompletionOptions.tags` (and `tags` in the options
of `completeRequest` and chat sessions) or `--tag key=value`. Pass `runStore` to
append to a store you inject.

A call with an `operationId` (see "Following a call") and the record of an `llm agent`
run are run-record/v5 documents (`schemas/run-record/v5/run-record.schema.json`: every
member of the earlier versions, plus `operationId` and `aggregatesChildRuns`).
`aggregatesChildRuns` `true` marks a record whose `usage` and `cost` are the sums of its
child runs.

## Following a call

`complete` and `completeRequest` take `observer`, a `CallObserver` that receives each
event of the call in order; llm waits for a returned promise, and an observer that throws
or rejects changes nothing. Events are closed call-event/v1 objects
(`schemas/call-event/v1/call-event.schema.json`, `CALL_EVENT_SCHEMA`, type `CallEvent`)
with `schema`, `type`, `runId`, `operationId` (or `null`) and `at`, and no content:

- `call-started`, first;
- `attempt-started` (`attempt`, from 1), before each provider attempt is handed over;
- `attempt-ended` (`attempt`, `result`, `durationMs`, `usage`, `cost`), when it settles:
  `answered` when the provider resolved; `unknown` when it rejected while the signal was
  aborted, with a non-`LlmFailure` or with `PROVIDER_REQUEST_FAILED` (the provider may
  have performed it); `failed` for any other `LlmFailure`, and for an attempt the signal
  stopped before it was handed over (`failed` alone does not say whether a request was
  sent);
- `call-ended`, last and exactly once, before the call returns or rejects (`outcome`,
  `status`, `attempts`, `durationMs`, `usage`, `cost`, `errorCodes`). The first rule that
  applies decides `outcome`: `succeeded` for status `success` or `tool_calls_pending`, or
  a resolved `completeRequest`; `unknown` when any attempt of the call is `unknown`,
  whatever follows it and whatever the status is; `cancelled` for status `cancelled`;
  otherwise `failed`. `succeeded` does not say that every attempt was answered: an earlier
  lost attempt shows only in its own `attempt-ended`.

A missing cost is `{ "amount": null, "currency": null, "source": "unknown" }`, never 0.
`operationId`, a non-empty string option, is carried by every event and stored on the run
record, never in `tags`; any other value refuses the call before the provider
(`input_invalid`, `REQUEST_INVALID`). llm does not deduplicate calls by it.

An aborted `signal` stops further attempts: `complete` returns `cancelled` with one
`CANCELLED` error, and a `completeRequest` aborted before its provider call rejects with
`CANCELLED` and calls no provider. The root export `PROVIDER_RECOVERY` states per
registered provider that llm cannot look up a past call and that a repeat is not safe
(`README.md` "Providers").

## Quality signals

A signal is one number about one run, attached by its run ID, and conforms to
`schemas/signal/v1/signal.schema.json`: `runId`, `metric` (a free-form dotted
identifier such as `accepted` or `review.high_findings`), `value` (any JSON
number), `source` (`deterministic`, `evaluator`, `consumer` or `person`),
`recordedAt` and the optional `sourceId` and `note`. Record one with
`llm feedback` (above) or the library function `recordSignal(input, options)`,
which takes `runId`, `metric`, `value` and the optional `source` (default
`consumer`), `sourceId` and `note`, plus `options.runStore`, and resolves the
stored signal. It rejects with an `LlmFailure` and writes nothing for an invalid
signal or a run ID the store does not hold (`REQUEST_INVALID`), for a store that
cannot be resolved or has no `appendSignal` (`CONFIGURATION_INVALID`) and for a
failing store (`SOURCE_RESOLUTION_FAILED`).

Signals are records of their own: the `RunStore` has the optional methods
`appendSignal(signal)` and `readSignals(runId)` (the signals of a run in the
order appended), and the `jsonl` store keeps them in `<root>/signals/<YYYY-MM-DD>.jsonl`,
apart from the run records, which a signal never changes. A store without these
methods receives no signals.

`llm` defines four metric names and records them itself, three with the source
`deterministic`. Two follow the run record: `llm.parameters_valid` (1 or 0) for
every `completeRequest` call, `llm req` included, that reached the construction
of its parameters, and `llm.schema_valid` (1 or 0) for every run whose record's
`schemaValid` is not `null`. A `completeRequest` call whose bundle has an output
schema now sets `schemaValid` by checking the returned content against the
substituted schema. A failed signal append is reported like a failed record
append: one added `SOURCE_RESOLUTION_FAILED` error, the result kept. The third,
`eval.pass`, is recorded by `llm eval` on its case runs (see "Evaluation sets"). The
fourth, `eval.score`, is recorded by `llm eval` with the source `evaluator` and
`sourceId` the evaluator run ID (see "The evaluator grader").

## Evaluation sets

A request bundle may hold evaluation cases in `<request-name>.eval/`: one file
`<case-id>.json` for each case, conforming to
`schemas/eval-case/v1/eval-case.schema.json` (`schema`, `parameters` (an object) and
`grader`). The grader is one of `{ "type": "equals", "expected": <JSON> }` (the output
parsed as JSON equals `expected`; member order is ignored, array order is not),
`{ "type": "subset", "expected": <JSON> }` (an object `expected` is held member by
member at every level, any other `expected` is compared as `equals` does) and
`{ "type": "schema", "schema": <JSON Schema> }` (Ajv 2020). The grade is 1 when the
grader passes and 0 otherwise; null or non-JSON content fails every grader. Only
`llm eval` reads the directory; loading, listing, dry-running and completing a
request ignore it.

```text
llm eval <request> [--variant <v>]... [--case <id>]...
```

It runs each chosen case against each chosen variant (the `--variant` names in
order, else the `default` variant of the variants file, else the bundle as it is,
row `default`; the `--case` names, else every case in ascending case-ID order), one
`completeRequest` call after another, recorded in the configured run store. The run
records of one invocation, a failed run's included, carry one new `evaluationId`; a
case run that returns and has a deterministic grader gets one signal `eval.pass` (the grade, 0 or 1) with the source
`deterministic`, and one that rejects counts as not passed and gets none. It prints
`evaluation <evaluation-id>` and a table with the columns
`variant cases passed rate tokens cost latency_ms`, one row per variant in the order
run: the case runs, the passed count, passed divided by cases with two decimals, the
input plus output tokens, the sum of the reported costs as a plain number or
`unknown`, and the mean `durationMs` of the runs that returned, rounded, or `-`. It
exits 0 whenever every chosen case ran, failing cases included. A harness error (no
such request, a request without cases, an invalid case file or a `schema` grader that
does not compile, an evaluator request that is not found or has no numeric `score` in its
output schema, an unknown `--case` or `--variant`, found before any provider call,
and a run record or signal that cannot be written) exits 1 with one JSON object
(`status` `configuration_error`) on stderr and no table; a missing request name, an
option without a value and an unknown option exit 2 and run nothing.

### The evaluator grader

A case file may name `schemas/eval-case/v2/eval-case.schema.json`
(`https://schemas.handschuh.dev/llm/eval-case/v2`): every member and grader of
eval-case/v1, plus a fourth grader, `evaluator`, an LLM judge that is itself a request.
Each case file is validated against the version its `schema` names; v1 case files work
as before and cannot hold an evaluator grader.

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

`request` names a request of any configured request directory. `parameters` maps the
parameter names of the evaluator to `{ "from": "case", "parameter": "<name>" }` (that
member of the case's `parameters`) or `{ "from": "output" }` (the content the case run
returned, as a string). The output schema of the evaluator (its
`<request-name>.outputSchema.json`, or the one of its default variant) must be an object
schema with `score` in `required` and `properties.score` of type `number` or `integer`,
and `properties.rationale`, if declared, of type `string`; anything else, an evaluator
that no configured directory holds, and an evaluator without an output schema are a
`configuration_error` before any provider call or run record.

After each such case run that returns content, `llm eval` runs the evaluator once as an
ordinary recorded `completeRequest` call (default variant) whose run record carries
`parentRunId`, the run ID of the evaluated run, and no `evaluationId`. A numeric `score`
in the returned JSON object is recorded as the signal `eval.score` on the evaluated run
with the source `evaluator` and `sourceId` the evaluator run ID; the rationale is not
stored. A rejected evaluator call or any other output records no signal and the
evaluation goes on; a failed case run gets no evaluator run. A case with an evaluator
grader gets no `eval.pass` signal and counts as not passed in the table, which counts
the case runs only. llm ships no evaluator request.

## Budgets

Budgets refuse a run before the provider is called. Declare them in the member
`budgets` of `config.json` (`<working directory>/.config`, `~/.llm` and the
`LLM_CONFIG` directory, in that order, merged member by member with the later
layer winning); without it there are no budgets. Each member of `budgets` is a
named budget with the optional members `request` (a request name; without it the
budget is global and applies to every run, with it only to `completeRequest`
calls for that request, so to `llm req` and `llm summarize`), `period` (a
positive integer and `h` or `d`: `1h`, `1d`, `30d`), `maxRuns`, `maxTokens` (the
sum of the four token counts), `maxCostUsd` (provider-reported USD costs) and
`maxCallCostUsd`. A budget sets at least one limit and a `period` whenever it
sets `maxRuns`, `maxTokens` or `maxCostUsd`:

```json
{ "budgets": { "daily": { "period": "1d", "maxRuns": 200, "maxCostUsd": 5 } } }
```

Before a run validates or calls the provider, the spend of each budget that
applies is computed from the run store over the period ending now (refused runs
are left out). A run is refused when the spend is at or over a limit: it makes no
provider call and ends with status `budget_exceeded`, one `BUDGET_EXCEEDED` error
of phase `budget` that names the budget, its period, the limit and the current
spend, and is recorded with status `budget_exceeded`. `completeRequest` rejects
with an `LlmFailure` of that code, and `llm req` and `llm summarize` print the
JSON error object on stderr and exit 1.
Runs of unknown cost count toward run and token limits only.
An invalid budget, or a run store that cannot be resolved or
read while a limit applies, stops the call before the provider
(`configuration_error`, `CONFIGURATION_INVALID` or `SOURCE_RESOLUTION_FAILED`).
A record with `aggregatesChildRuns` counts as a run and adds no tokens and no cost.
Each provider request of a call under a `maxTokens` or `maxCostUsd` budget carries
`remainingBudget` (`tokens`, `costUsd`: the smallest of each left). A run that made no
provider call counts as zero cost. Without a caller limit, `costUsd` is absent when a
counted run made a provider call and has no reported USD cost. The claude CLI gets the
smaller of the smallest `maxCallCostUsd` and `remainingBudget.costUsd`, of those
present, as `--max-budget-usd`; no other provider uses either. A budget with only
`maxCallCostUsd` never refuses a run. Nothing locks the store, so two concurrent
processes may both start a run. `npm test` applies no budget of the developer's
configuration (`tests/support/budget-guard.ts`).

`complete` and `completeRequest` also take the option `remainingBudget`, the caller's
limit for this call: optional `tokens`, `costUsd` (US dollars) and `deadline` (a
`Date`). The provider request then carries, also without a configured budget, the
smallest of the caller's and the configured `tokens` and `costUsd`, or the only one
known, and the caller's `deadline`. A limit that is used up (`tokens` or `costUsd` of
0 or less, or a `deadline` not after the current time) refuses the call before the
provider, as a budget does, with a message that names the member; an invalid member
refuses it with `REQUEST_INVALID`. It is checked once, before the first provider
request, and llm does not stop a call in flight at the deadline (use `signal`). Chat
sessions, `llm agent`, `llm eval` and the CLI take no caller limit.

## Request fields

- `schema` is required and must be exactly
  `https://schemas.handschuh.dev/llm/request/v1`.
- `task` may be a non-empty string or a structured JSON object. String tasks may
  name an existing permitted regular file under the configuration root; object
  tasks remain objects at the request boundary and are validated directly.
- `systemPrompt` is a required non-empty string. If it names an existing
  permitted regular file under the configuration root, its UTF-8 contents are
  loaded; otherwise it is treated as literal text.
- `provider` defaults to `claude` (see [Provider and credentials](#provider-and-credentials)).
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
still receive the versioned `llm/response/tool-capable` envelope and its `toolResults`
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
`BUDGET_EXCEEDED` and the error phase `budget` (see "Budgets"). The seven fields:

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
- `input_invalid`: request shape or task-schema validation failed.
- `configuration_error`: configuration, source, schema, or adapter setup failed.
- `provider_error`: part of the public response contract; the built-in
  provider-call path retries ordinary provider failures and returns
  `attempts_exhausted` when the failed-attempt limit is reached.
- `output_invalid`: output was not valid JSON or did not satisfy `outputSchema`
  after the iteration limit was reached.
- `attempts_exhausted`: provider failures reached `maxFailedAttempts`.
- `budget_exceeded`: a budget, or the caller's used-up limit, refused the run before
  the provider was called (see "Budgets").

Provider failures and successful iterations are counted separately. When an
output schema is configured and a provider returns invalid output, the library
constructs a bounded correction prompt and tries again until `maxIterations`.
Errors are sanitized and bounded; at most ten are returned and each message is
limited to 500 characters.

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

The `README.md` "Library API" section lists every root export by stability tier:
stable (semver-governed) or experimental. It also names the internal symbols,
which the package root does not export.

The public exports also include:

- `completeRequest({ requestName, parameters, assignments, files, settings, provider })`
  for running a named request bundle with one provider delegation; it returns
  the raw provider result together with the run fields of the call (`runId`,
  `provider`, `model`, `startedAt`, `durationMs`, `usage`, and `cost`), and a
  call that fails rejects as before without them. Every call also appends a
  run record, and the result's `errors` member is empty unless that record or a
  signal could not be appended. `variant` (a variant name, see "Dynamic requests") chooses a
  variant of a bundle with a variants file; the run record then carries
  `variant.name`;
- `RunStore`, `RunStoreFactory`, `resolveRunStoreConfig`, `RUN_RECORD_SCHEMA` and
  the `RunRecord` type for the run store (see "Run records");
- `selectRuns(store, filter)`, which reads a `RunStore` and resolves to `{ runs, invalid }` (the
  records that match every member of `RunFilter`, newest first, at most `limit`, and every invalid
  line the store reported), with `parseRunTime(text, now)` for the ISO and relative times of the
  `since` and `until` members (the filter behind `llm runs`), and the `RunFilter`, `RunMetricFilter`
  and `RunSelection` types; its `operationId` member keeps the runs of one operation, and its `metric` member (`{ name, op?, value? }`) keeps the runs with a signal
  of that metric that satisfies the comparison, read with the store's `readSignals` (none for a store
  without it) before `limit` applies;
- `recordSignal`, `SIGNAL_SCHEMA` and the `Signal`, `SignalSource`, `RecordSignalInput`
  and `RecordSignalOptions` types for quality signals (see "Quality signals");

- `summarizeRuns(records, by, signals?)`, which returns the run-summary/v2 document of a list of run
  records grouped `by` `request`, `variant`, `model`, `provider`, `operation` or `tag:<key>`, with the per-metric
  `metrics` of the signals of their runs in every group, `percentile(values, p)` and
  `rate(count, total)`, the `RUN_SUMMARY_SCHEMA` constant and the `RunSummary`, `RunSummaryGroup`,
  `RunSummaryGrouping` and `RunSummaryMetric` types (the summary behind `llm runs summary`);
- `variantDigest(inputs)` for the digest of a request variant, with the
  `VARIANT_SCHEMA` constant and the `VariantInputs` and `RequestVariant` types;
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
  with the `ProviderRecovery` type and `RUN_RECORD_V5_SCHEMA` (see "Following a call");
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
(pass your own `runStore` in a test). See `README.md` "Scripted provider for
tests: `@mchandschuh/llm/testing`" and `samples/scripted-provider.mjs`.

The same subpath exports versioned consumer fixtures, so that a consumer can
test its adapter against every response version without a provider:
`FIXTURE_SCENARIOS` (`structured-success`, `invalid-output`, `cancellation`,
`tool-use`, `missing-usage-cost`), `FIXTURE_RESPONSE_VERSIONS` (`v1`, `v2`,
`v3`), `requestFixture(scenario)` and `responseFixture(scenario, version)`.
`v3` equals what `complete` returns, `v2` is `response/v2` of tag 0.5.0, and `v1`
is the closed six-member shape at commit 15f0aad that shows only three
scenarios. An unknown scenario or version throws. `README.md` "Consumer
fixtures and schema compatibility" has the table of the schema versions that
each tag produces and accepts, and `samples/response-fixtures-adapter.mjs` is
the adapter test against both versions.

### Chat sessions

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

See `README.md`, `schemas/request/v1/request.schema.md`, and the three
`samples/chat-*.mjs` programs for provider-free executable examples.

For deterministic tests, inject a small provider instead of making a network
call:

```ts
import { complete } from '@mchandschuh/llm';
import type { LlmProvider } from '@mchandschuh/llm';

const provider: LlmProvider = {
  async complete() {
    return JSON.stringify({ ok: true });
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
```

An injected provider receives a normalized `ProviderCompletionRequest` and must
return raw completion text. It is the preferred seam for unit tests and local
adapters. Do not instantiate network providers in tests unless an integration
test explicitly requires that evidence.

The raw provider seam is unified across protocol versions. Implement one
`LlmProvider.complete` overload set: v1 requests return raw text, while tool-capable
requests return `ProviderCompletionResponse`. The tool-capable request overload must be
declared before the broader v1 overload because tool-capable extends the common provider
request shape. The high-level `complete` and `complete` functions remain
versioned convenience entry points for terminal `llm/response/v3` and
`llm/response/tool-capable` envelopes.

### Workspace file tools

`createWorkspaceTools({ root, maxReadBytes?, allowCommands?, maxOutputBytes? })`
returns `{ tools, invoker }`: the five tool definitions below and a `ToolInvoker` that performs them inside one existing
directory, the workspace root.

| Tool | Arguments | Result |
| --- | --- | --- |
| `read_file` | `path` | `{ content, truncated }` |
| `write_file` | `path`, `content` | `{ bytes }`, the size written |
| `list_directory` | `path` (`.` is the workspace root) | `{ entries: [{ name, type }] }` |
| `edit_file` | `path`, `oldText`, `newText` | `{ bytes }`, the new size of the file |
| `run_command` | `argv`, optional `timeoutMs` | `{ exitCode, stdout, stderr, timedOut, truncated }` |

```ts
import { chatFactory, createWorkspaceTools } from '@mchandschuh/llm';

const { tools, invoker } = createWorkspaceTools({ root: workspace });
const session = chatFactory.createSession({
  request: { schema, task, systemPrompt, toolOptions: { tools, autoInvoke: true, maxRounds: 8, maxCalls: 16 } },
  toolInvoker: invoker,
});
```

- Sandbox: every `path` resolves relative to the workspace root, and an absolute
  path is accepted only inside it. `..`, absolute paths elsewhere and symbolic
  links that resolve outside are rejected and nothing is performed, as is a link
  that cannot be resolved. `..` is applied to the path text before links are
  looked up. It is no protection against another process changing the workspace
  during a call, or against hard links.
- `read_file` returns at most `maxReadBytes` bytes of UTF-8 text (65536 when
  omitted) and sets `truncated` when that is not the whole file.
- `write_file` creates or replaces a file and creates no directories.
- `list_directory` sorts by name; `type` is `file`, `directory` or `other`
  (symbolic links are `other`).
- `edit_file` replaces exactly one occurrence of `oldText`; an empty `oldText`,
  no match, or several matches (overlapping ones count) is an error that changes
  nothing.
- `run_command` runs `argv[0]` with the other elements as literal arguments, with
  no shell and no stdin, in the workspace root. `argv[0]` must be exactly equal to
  an entry of `allowCommands`, which is empty when omitted, so by default
  nothing runs; anything else, an invalid `argv` or `timeoutMs` (an integer from
  1 to 2147483647), and an executable that cannot be started are tool errors
  and nothing is started. A command still running after `timeoutMs`
  milliseconds (60000 when omitted) is killed together with the processes it
  started in its process group, and the call returns `timedOut: true` and
  `exitCode: null`. `stdout` and `stderr` hold at most `maxOutputBytes` bytes
  each (65536 when omitted), with `truncated` true when either was longer; the
  command is not stopped by the cap. A non-zero exit is a result, not an error.
  Only the working directory is the workspace root: an allowed command can reach
  any file or network the calling process can and inherits its environment.
- A tool error is a rejected `invoke`, which `autoInvoke` turns into an error
  tool result. One invoker runs its calls one at a time, so a running command
  delays the calls after it until it ends or times out.

### Agent command: `llm agent`

```text
llm agent <prompt> [--agent <name>] [--workspace <dir>] [--tools read,write,list,edit,run] [--allow-command <exe>]... [--system <file>] [--max-rounds <n>] [--format=full|raw]
llm agent -c <prompt> [--print-chat-id] [the options of llm agent]
llm agent --continue <prompt> [--max-rounds <n>] [--format=full|raw]
```

Runs a bounded loop of rounds over the workspace tools above, with the prompt as
the task. A round is one model reply, obtained by one completion call (which
retries a failed provider call), together with the tool calls the reply returns;
their results go to the next round.

- `--agent <name>`: run the named agent (below); once; not with `--continue`.
- `--workspace <dir>`: the directory the tools are confined to; default the
  current directory; it must exist.
- `--tools <list>`: comma-separated `read` (`read_file`), `write` (`write_file`),
  `list` (`list_directory`), `edit` (`edit_file`), `run` (`run_command`);
  default `read,list` (read-only). The model is offered exactly the selected
  tools.
- `--allow-command <exe>` (repeatable): the executables `run_command` may start.
  `run` requires at least one `--allow-command`.
- `--system <file>`: the file's content is the system prompt of every provider
  call; without it a short built-in prompt is used.
- `--max-rounds <n>`: a positive integer, default 20.
- `--format=raw` (default) prints the final answer; `--format=full` prints the
  agent-run/v1 document.
- A missing prompt, an unknown tool, an invalid `--max-rounds`, `run` without
  `--allow-command`, a `--workspace` that is not an existing directory and an
  unreadable `--system` file exit 2 with a JSON error object on stderr and no
  provider call.

The run is reported as an agent-run/v1 document
(`schemas/agent-run/v1/agent-run.schema.json`, closed): `schema`, `runId` (new
for every run), `stopReason`, `rounds` (model replies received), `toolCalls`
(calls passed to the workspace tools, rejected ones included), `output` (the
final answer, otherwise null) and `errors` (`{ code, message }`).

| `stopReason` | Exit | Output |
| --- | --- | --- |
| `final_answer` | 0 | The answer on stdout (`raw`), or the document on stdout (`full`). |
| `max_rounds` (the limit was reached; the last round's tool calls were performed) | 1 | The document on stderr, in both formats. |
| `error` (a failure ended the run) | 1 | The document on stderr, in both formats. |

A tool call the tools reject (a path outside the workspace, a command that is not
allowed) does not end the run: the model gets an error tool result. Without
`-c` or `--continue`, an agent run persists no session and prints no chat ID.

Agent runs are recorded as child runs. Each provider round appends one child record, a
run-record/v4 document (`schemas/run-record/v4/run-record.schema.json`: run-record/v2 plus
`toolCallDetails`) whose `parentRunId` is the agent run's `runId` (the one the document prints):
the round's `usage`, `cost`, `stopReason` and `status`, its `durationMs` up to the end of its last
tool call, and `toolCallDetails`, one entry for each tool call (`name`, `argumentsDigest`, the
SHA-256 of the canonical serialization of the arguments, `outcome` `ok` or `error`, and
`durationMs`); an entry never holds the arguments, the result or any file content. After its rounds
the run appends its own run-record/v5 record, with `aggregatesChildRuns` `true`, under the printed `runId`, without `parentRunId`,
whose `usage` and `cost` sum those of its rounds (`cost` is `unknown` unless every round reported
one) and whose `status` is `success`, `tool_rounds_exhausted` or the failure's status. `llm runs
show <agent-run-id>` and `llm runs --parent <agent-run-id>` list the rounds. A run store that cannot
be resolved or rejects an append changes nothing about the run's output, document or exit status.
A library caller of `runAgentSession` or `runAgent` cancels a run with `signal`, which reaches
every completion call and tool invocation.

Named agents: `llm agent --agent <name> <prompt>` loads the definition
`<dir>/<name>/agent.md` from the directories of `agentDirectories`, an array of
absolute directory paths in the layered `config.json` (resolved like
`requestDirectories`; every entry an existing absolute directory).

- A definition is YAML front matter between a first line `---` and a closing
  `---` line, then the system prompt (trimmed). Members, no others:
  `description` (non-empty string), `tools` (list of `read`, `write`, `list`,
  `edit`, `run`), `allowCommands` (list of executables, at least one when `tools`
  has `run`, otherwise `[]`), `maxRounds` (positive integer), and the optional
  `provider`, `model` (non-empty strings) and `thinking` (`minimal`, `low`,
  `medium`, `high`, `xhigh`). Schema:
  `schemas/agent-definition/v1/agent-definition.schema.json`. llm reads plain and
  quoted strings, integers, `#` comments and block (`- item`) or flow (`[a, b]`)
  lists of strings; quote a value containing `: `.
- The definition supplies the tools, the allowlist, the round limit, the system
  prompt and the provider, model and thinking of every provider call. `--tools`,
  `--allow-command`, `--max-rounds` and `--system` on the command line override
  its values; the `--allow-command` options replace the whole `allowCommands`
  list. A `provider` that no adapter is registered for fails the run before any
  provider call.
- Every run record of the run has the agent name as its `requestName`
  (`llm runs --request <name>`); a run without `--agent` records none.
- A name in more than one directory (the message names each), a name in none, a
  missing or relative `agentDirectories` and an invalid definition exit 1 with a
  `configuration_error` JSON object on stderr and no provider call.
- `llm agent -h` documents `--agent` and lists the available agents, one line
  each with name and `description`; an agent in more than one directory or with
  an invalid definition is not listed as available. The help exits 0 whatever the
  configuration holds.
- `--agent` works with `-c` but is a usage error with `--continue`: a continued
  session does not apply the definition's provider settings, and its run records
  have no `requestName`.

Resumable agent sessions (the store is the one of `llm -c`):

- `llm agent -c <prompt> [--print-chat-id]` runs the agent as `llm agent <prompt>`
  does and saves the run as a new agent session under a new chat ID, at the end
  of every run that called the provider, whatever its `stopReason`. The handoff is
  that of `llm -c`: with `--print-chat-id`, stdout is only the line
  `export LLM_CHAT_ID="<id>"` and the run's own output goes to stderr, so
  `eval "$(llm agent -c '<task>' --print-chat-id 2>/dev/null)"` works.
- `llm agent --continue <prompt>` continues the session named by `LLM_CHAT_ID`:
  the run starts from the saved history plus the prompt as a new user message,
  and the same session is extended at the end, whatever the stop reason (a
  session saved at `max_rounds` continues with its last tool results). Without
  `LLM_CHAT_ID`, or with an ID that names no session, it exits 1 with a
  `configuration_error` JSON object on stderr and no provider call.
- The history keeps assistant tool calls and their tool results in order. The
  workspace (absolute), the tool selection and the allowlist of the starting run
  are stored with the session and reused on continue from any directory, so
  `--workspace`, `--tools`, `--allow-command` and `--system` with `--continue`
  are usage errors (exit 2); `--max-rounds` and `--format` are allowed.
  `-c` with `--continue`, `--print-chat-id` without `-c`, and `-c` without a
  prompt are usage errors too, with no provider call and no session written.
- The other kind of session is rejected: `llm agent --continue` refuses a chat
  session of `llm -c` and `llm <prompt>` refuses an agent session (exit 1,
  `configuration_error` naming the command that continues it, session unchanged).
- Agent sessions are closed chat-session/v2 documents
  (`schemas/chat-session/v2/chat-session.schema.json`: `schema`, `chatId`,
  `request`, `agent`, `history`, `updatedAt`); chat sessions stay
  chat-session/v1.

## Agent workflow

1. Read the request and response schemas before composing a request.
2. Keep task data, system instructions, reference files, and output schemas
   explicit and bounded.
3. Use `outputSchema` whenever downstream code needs structured data; treat
   `output.value` as untrusted until the response status is `success`.
4. Keep credentials outside committed files and inspect the sanitized response,
   not provider-specific exceptions or raw network errors.
5. For code changes, run `npm run typecheck`, `npm test`, and `npm run build`.
6. For a CLI registration problem, rerun
   `./scripts/install_agent_skill.mjs "$HOME/.cline/skills"` and verify
   `command -v llm`.

Do not claim a successful command exit alone proves a successful completion:
inspect the response envelope’s `status`, `output`, counters, and `errors`.
