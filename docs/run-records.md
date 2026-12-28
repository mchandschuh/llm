# Run records and run stores

What llm records about every call, where it keeps it, and how to list and prune it.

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
[`schemas/run-record/v1/run-record.schema.json`](../schemas/run-record/v1/run-record.schema.json)
(or, for a run of a bundle with a variants file, to
[`schemas/run-record/v2/run-record.schema.json`](../schemas/run-record/v2/run-record.schema.json),
which adds `variant.selection`; or, for a request run whose data policy stores
content, to
[`schemas/run-record/v3/run-record.schema.json`](../schemas/run-record/v3/run-record.schema.json),
which adds `content`, see "Data policies"; or, for a round of an agent run, to
[`schemas/run-record/v4/run-record.schema.json`](../schemas/run-record/v4/run-record.schema.json),
which adds `toolCallDetails`, see [Child runs of an agent run](agent.md#child-runs-of-an-agent-run); or, for a call with
an `operationId` and for the record of an agent run, to
[`schemas/run-record/v5/run-record.schema.json`](../schemas/run-record/v5/run-record.schema.json),
which holds every member of the versions before it and adds `operationId` and
`aggregatesChildRuns`) and holds:

| Group | Members |
| --- | --- |
| Identity | `runId` (the `runId` of the response/v3 envelope), `tags`, and the optional `requestName`, `requestDirectory`, `variant` (`digest`, and `name` and `selection` for a bundle or a named agent with a variants file), `parentRunId` and `evaluationId` |
| Inputs | `inputDigest`, the SHA-256 of the canonical serialization of `{ parameters, files }` (names and content digests of the files, never paths); `null` when the call failed before its inputs were resolved |
| Execution | `provider`, `model`, `attempts` (provider calls made), `failedAttempts`, `correctionRetries`, `toolRounds`, `toolCalls`, `stopReason` (the decision of the last provider response), `startedAt`, `durationMs` |
| Operation | only in run-record/v5: `operationId`, the caller's option (see [Following a call](following-a-call.md)), and `aggregatesChildRuns`, `true` on the record of an agent run, whose usage and cost are the sums of its child runs |
| Usage and cost | `usage` and `cost` as in response/v3, with the `reported` or `unknown` cost source |
| Outcome | `status` (the response/v3 status), `schemaValid` (`null` unless an output was checked against the output schema) and `errorCodes` |

Without a data policy a record holds digests and never content: no parameter
value, prompt, message, file content, output or credential; only a request's
data policy (see "Data policies") adds content, in a run-record/v3 record. The optional members that a later version
fills (`parentRunId`, `evaluationId`) are in the schema now so that filling
them does not change it; llm fills `evaluationId` only for the case runs of
`llm eval` and `parentRunId` only for the evaluator runs of `llm eval` (see
[Evaluation sets](evaluation.md) and [The evaluator grader](evaluation.md#the-evaluator-grader)) and for the
round records of an `llm agent` or `runAgent` run (see
[Child runs of an agent run](agent.md#child-runs-of-an-agent-run)), and no other record carries either.
A `completeRequest` call
that sets an [attempt limit](requests.md#retry-and-correction) still appends one
record, which counts every attempt: used-up retries give it the status
`attempts_exhausted`, and used-up correction rounds `output_invalid` with
`schemaValid` false.
A `completeRequest` record
carries the `variant.digest` that `llm req <request-name> --dry-run` prints for
the same options, `variant.name` when the bundle has a variants file (the name
of the chosen variant, the default included; see [Request variants](requests.md#request-variants)), and the
directory of the request bundle it loaded (`null` when none was located).
Every record of an agent run carries a `variant.digest` over the values that run used; it is not the digest of
`llm req --dry-run` (see [The variant digest](agent.md#the-variant-digest)).

### The run store

`RunStore` is the interface of a store: `append(record)`, `read(runId)` and
`iterate(range)`, whose range holds an optional inclusive `from` and `to` that
bound `startedAt`. An append can be repeated: appending a record that is
deep-equal to the record the store already holds under its run ID (the one
`read` resolves) resolves and stores nothing more, and appending a different
record under a stored run ID rejects with `RunRecordConflictError` (an `Error`
of that `name` whose `runId` is the run ID) and leaves the stored record as it
is. Its optional methods `appendSignal(signal)` and `readSignals(runId)` store quality signals (see [Quality signals](quality-signals.md#quality-signals)), and its optional method
`prune(cutoff, options)` removes what is older than the cutoff (see "Pruning runs: `llm runs prune`"). `RunStoreFactory.register(type, factory)` adds a store type
and `RunStoreFactory.createRunStore(config)` creates the store of a
configuration; both know the built-in and the registered types only.
`resolveRunStore(options)` gives the configured store, an adapter's included (see
[Store adapters](#store-adapters)). `resolveRunStoreConfig()` resolves the configuration like the
chat-session store does: the `runStore` member of `config.json` in
`<working directory>/.config`, then in `~/.llm`, then in the directory
`LLM_CONFIG` names, merged member by member, each member taken whole from the
last layer that sets it. Every member is returned, and passed to the store, as
its settings. `type` and `rootDirectory` are then resolved (a relative
`rootDirectory` resolves against the working directory), the environment
variables `LLM_RUN_STORE` (the type) and `LLM_RUN_STORE_ROOT` (an absolute
directory) winning over every file. Without a setting the store is the
default `jsonl` store under `~/.llm/runs`. The member `runStore.retention` of the
same layers is the default duration of `llm runs prune` (see "Pruning runs: `llm runs prune`"); no
other command reads it. A `type` or `rootDirectory` that is not a
non-empty string, a relative `LLM_RUN_STORE_ROOT` and a type that is neither
built in, registered nor an adapter fail with `CONFIGURATION_INVALID`.

```json
{ "runStore": { "type": "jsonl", "rootDirectory": "/var/lib/llm/runs" } }
```

The default `jsonl` store keeps one file per UTC day of `startedAt`,
`<root>/<YYYY-MM-DD>.jsonl`, with one record per line. It is append-only: a
record is validated against the run-record version its `schema` member names (v1,
v2, v3, v4 or v5) and appended, and no byte already written is rewritten and no
record is edited. To keep an append repeatable it first looks for the run ID in
every record file, so the cost of an append grows with the store, and it takes no
lock: two appends of one run ID made at the same time may both be written. Only `llm runs prune` removes records and signals, and only the ones
older than its cutoff. The root is created on
the first append. Records are validated again when they are read, each against the version it names: `iterate`
yields every valid record of its range and, for each line that is not a valid
run record, the entry `{ invalid: { location, reason } }` instead of skipping it.
`location` is a string in which the store says where the record is (for the
`jsonl` store `<file>:<line>`, the line number 1-based); callers print it and
never parse it. `read` rejects with an error naming the file and the line when
the line that holds the run ID is invalid.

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

### Store adapters

A run store or chat-session store type that is neither built in (`jsonl`, `file`,
`tempFile`) nor registered with `RunStoreFactory.register` or
`ChatSessionStoreFactory.register` names an adapter: an ES module of your own,
which the command and the library load for you. The member `storeAdapters` of
`config.json` maps the type to the absolute path of its `module`:

```json
{
  "runStore": { "type": "database", "url": "postgres://localhost/llm" },
  "chatSessionStore": { "type": "database" },
  "storeAdapters": { "database": { "module": "/opt/llm/database-store.mjs" } }
}
```

The module exports `createRunStore(settings)`, `createChatSessionStore(settings)`
or both, each returning the store (or a promise of it):

```js
export function createRunStore(settings) {
  return openRunStore(settings.url); // a RunStore
}

export function createChatSessionStore(settings) {
  return openChatSessionStore(settings.url); // a ChatSessionStore
}
```

`settings` is what `resolveRunStoreConfig()` or `resolveChatSessionStoreConfig()`
returns: `type` and every other member of `runStore` or `chatSessionStore` (a run
store also gets the resolved `rootDirectory`). llm calls the function each time
it resolves the store, which can be more than once for one call, so keep a
connection in the module, not in the store it returns.

Because an adapter is code that runs in your process, only your own
configuration may name it: `~/.llm/config.json` and the `config.json` of the
directory `LLM_CONFIG` names, the later one winning for a name both hold.
A storeAdapters member in the configuration of the working directory is never read.
Its `runStore` and `chatSessionStore` members are read, though, so a checkout can
select among the adapters you name and add settings you have not set yourself
(your own value of a member wins over the checkout's). An adapter therefore must
not send data to an address it takes from a setting without checking it.

`resolveRunStore(options)` and `resolveChatSessionStore(options)` give the
configured store, with the options of `resolveRunStoreConfig` and
`resolveChatSessionStoreConfig`; `complete`, `completeRequest`, `recordSignal`,
the budget check and the `llm` commands resolve their store the same way. A type
that nothing resolves, a `storeAdapters` member or entry of another shape, and a
module that is not an absolute path, cannot be loaded or lacks the function asked
for fail with an `LlmFailure` of code `CONFIGURATION_INVALID`, which each caller
reports as it reports a store that cannot be resolved.

`@mchandschuh/llm/testing` has a conformance suite and an in-memory store for each kind of
store, to check an adapter with (see
[Store conformance suites and in-memory stores](testing.md#store-conformance-suites-and-in-memory-stores)).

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
[`schemas/run-record/v3/run-record.schema.json`](../schemas/run-record/v3/run-record.schema.json)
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
record. The `tags` of a library call must be a plain object with non-empty names
and string values: any other value refuses the call with `REQUEST_INVALID`
before the provider is called.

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
| `--parent <run-id>` | `parentRunId` equals the run ID: the child runs of that run, such as the rounds of an agent run (see [Child runs of an agent run](agent.md#child-runs-of-an-agent-run)); a run without `parentRunId` is never selected |
| `--since <time>`, `--until <time>` | `startedAt` is at or after, or at or before, the time (both ends are inclusive) |
| `--limit <n>` | only the `n` newest of the matching runs are listed; a positive integer |

A run without the member an option names (no `requestName`, a `null` provider,
no `variant`, no `operationId`) matches no filter on that member.

**Runs of one operation.** `--operation <id>` (also `--operation=<id>`) selects the runs
whose record carries that `operationId`, the caller's option of `complete`,
`completeRequest` and `runAgent` (see [Following a call](following-a-call.md)); `llm runs`,
`llm runs summary` and `llm runs export` take it, combined with the other options, and
`llm runs summary --by operation` totals each operation separately. A `runAgent` run given an
`operationId` carries it on its own record and on the record of every round, so `--operation`
selects them all. `llm agent` records no `operationId`, so `--operation` selects none of its runs.
An agent run is totalled once under an operation only when its own record and its round
records carry that `operationId`: the record of the run itself then adds nothing to the
tokens and the cost (see [Summarizing runs](quality-signals.md#summarizing-runs-llm-runs-summary)).

`--metric <name>[<op><value>]` keeps the runs that have a signal of the metric
`<name>` (a signal metric name, [quality signals](quality-signals.md#quality-signals)) and, when an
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
names the location of each invalid line, `<file>:<line>` for the `jsonl` store), when `show` finds no
record with the ID (the JSON error envelope with status `input_invalid`, code
`REQUEST_INVALID`; a line that holds the ID but is invalid gives
`configuration_error`, `SOURCE_RESOLUTION_FAILED`, with the store's message, which for
the `jsonl` store names the file and the line), when a signal of the run that `show` or
`--metric` reads cannot be read (for the `jsonl` store, a line of the signal file that
holds the run's ID and is not a valid signal: the same envelope, with the store's message,
nothing on stdout, not even the record), or when the run store cannot be resolved (`configuration_error`,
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
`parentRunId`, `since` and `until` (Dates, inclusive, also passed to the store as its range),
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
