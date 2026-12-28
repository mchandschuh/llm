# Quality signals, summaries and exports

How quality is attached to a run after the fact, and how runs are compared and exported.

## Quality signals

Quality is often known only after the run, and by someone else. A quality
signal is one number about one run, attached by the run ID that `llm` returned
(`runId` of the response/v3 envelope, the `runId` of the run record). A signal
conforms to
[`schemas/signal/v1/signal.schema.json`](../schemas/signal/v1/signal.schema.json)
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

`llm feedback` records a signal for a run in the configured run store (see [The run
store](run-records.md#the-run-store)). Each option also takes the form `--option=value`; `--value` is a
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
runs (see [Evaluation sets](evaluation.md) and [The evaluator grader](evaluation.md#the-evaluator-grader)), they are the only
metric names `llm` defines.

| Metric | Recorded for | Value |
| --- | --- | --- |
| `llm.parameters_valid` | every `completeRequest` call (so `llm req` and `llm summarize`) that reached the construction of its parameters | 1 when the parameters were constructed and passed the parameter schema and the request's validation functions; 0 when constructing or validating them failed (the call still rejects as before) |
| `llm.schema_valid` | every run whose record has a `schemaValid` that is not `null`: a `complete` call or chat turn with an output schema, a `completeRequest` call whose bundle has an output schema, and, for an agent run whose final answer was checked against an [output schema](agent.md#output-schema), both the record of its last round and the record of the run | 1 when `schemaValid` is true, 0 when it is false |

When a `completeRequest` call returns and its bundle has an output schema, the
record's `schemaValid` is true when the returned content parses as JSON and
satisfies that output schema after parameter substitution, and false otherwise.
The check changes the call only when the request sets
[`maxCorrectionRounds`](requests.md#retry-and-correction). Without an output
schema `schemaValid` stays `null`. It also stays `null` for a call that rejects,
except one that rejects because its correction rounds are used up: its record has
`schemaValid` false, and the run gets `llm.schema_valid` 0.
`llm.parameters_valid` is recorded before `llm.schema_valid`.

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
filter options and `--limit` take the values and forms they take for
[`llm runs`](run-records.md#listing-runs-llm-runs), and `--limit` keeps the `n` newest of the matching runs before they are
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
  agent run is left out of these values and of the two below, see after this list);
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

An agent run (`llm agent` or `runAgent`) leaves one record for each of its rounds and one record of its own,
marked `aggregatesChildRuns`, whose usage and cost are the sums of its rounds (see
[Child runs of an agent run](agent.md#child-runs-of-an-agent-run)). A summary counts the tokens and the cost of an agent run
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

A record filter or `--limit` that selects part of an agent run counts, for that run,
the tokens and cost of the selected round records only; the agent run's own record does
not make up for the rounds left out. Take `--status success` as an example. Of an agent run
that ended with a final answer, `llm runs summary --by provider --status success` selects
the record of the last round and the agent run's own record, and none of the earlier
rounds, which asked for tools and have status `tool_calls_pending`. It therefore counts
the last round's tokens and cost only, which is not the whole spend of a run that had
earlier rounds.

No filter of `llm runs summary` selects the agent runs that succeeded with all their
rounds: `--status` matches the status of each record, not the outcome of the agent run
that a round belongs to. Their whole spend is in the agent runs' own records.
`llm runs --status success --format=jsonl` prints every record with status `success`;
of these, add up `usage` and `cost` over those marked `aggregatesChildRuns` (`true`),
the cost amounts of each currency apart. Leave the other records out: the last round of
each of these agent runs is among them and is already in its run's sums. Such a
record's `usage` sums the token counts that its rounds reported, and its `cost` is
`unknown` (that source and no amount), not a partial sum, when not every round reported a
cost in one currency.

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
of the valid runs is still printed, and a line on stderr names the location of each
invalid line, `<file>:<line>` for the `jsonl` store), when the run store cannot be resolved (the JSON error
envelope on stderr with status `configuration_error`, code `CONFIGURATION_INVALID`,
and nothing on stdout), or when a signal of a summarized run cannot be read (the
envelope with status `configuration_error`, code `SOURCE_RESOLUTION_FAILED`, with the
store's message, which for the `jsonl` store names the file and the line, and nothing on stdout); `2` for a usage error (the JSON error envelope with status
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

[`samples/consumer-measurement.mjs`](../samples/consumer-measurement.mjs) is the reference consumer flow: the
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
values and forms as they do for [`llm runs`](run-records.md#listing-runs-llm-runs) and are refused as it refuses
them; `--format` and `--metric` are not options of this command (as for `llm runs summary`, `--metric` is refused as an unknown option). `--output <file>` (or
`--output=<file>`, given once) writes the lines to that file instead of stdout,
replacing its content, and then nothing is written to stdout; the file is written only
once the arguments are valid and the store is resolved, so a usage or configuration
error creates none.

Each line is one envelope of the closed schema run-export/v1
([`schemas/run-export/v1/run-export.schema.json`](../schemas/run-export/v1/run-export.schema.json),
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
not a valid run record (a line on stderr names its location, `<file>:<line>` for the
`jsonl` store), or when
the signals of a run cannot be read (a line on stderr gives the store's message, which
for the `jsonl` store names the file and the line number); the other runs and signals are still exported, and a run
whose signals cannot be read is exported without signal envelopes. `2` for a usage
error (the JSON error envelope with status `input_invalid` and code `REQUEST_INVALID`
on stderr, nothing on stdout, no `--output` file): an argument `llm runs` refuses,
`--format`, an `--output` without a value or given twice, and a further argument.

#### Proposing a variant from outside llm

llm contains no optimizer and no command that changes a variants file. An optimizer
outside llm reads the export (the runs of a request, with `--request <name>`, and
their signals) and proposes a variant by writing it into the request bundle's
`<request-name>.variants.json` itself, as configuration: a new entry under `variants`
of the file described in [Request variants](requests.md#request-variants), which conforms to
[`schemas/request-variants/v1/request-variants.schema.json`](../schemas/request-variants/v1/request-variants.schema.json)
(or request-variants/v2 when the file declares a selection policy, or request-variants/v3, which requires the
`policy` too, when a variant sets an [attempt limit](requests.md#retry-and-correction)). The proposed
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
`llm runs` (see [Listing runs](run-records.md#listing-runs-llm-runs)), take the same values and forms and are refused as it refuses them; `--limit` counts
runs, not groups. `--metric`, `--parent` and `--operation` are not options of this command. Each option takes its value as the
next argument or after `=`, and every option but `--tag` may be given once.

The runs are grouped by the pair of their `requestName` and their `variant.digest`, each `null` for a run
without it. The groups are ordered by request and then by variant, each in ascending code-unit order with
`null` last. Each group holds:

- `request` and `variant`: the pair;
- `runs`: the number of runs of the group;
- `measuredRuns`: the runs whose record reports both `usage.inputTokens` and `usage.cacheReadTokens` and is not
  marked `aggregatesChildRuns` (the record of an agent run, whose counts are the sums of its rounds). A run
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
[`schemas/cache-reuse/v1/cache-reuse.schema.json`](../schemas/cache-reuse/v1/cache-reuse.schema.json).

To repeat a measurement away from the run store, export the runs and report on the file:

```text
llm runs export --output runs.jsonl
llm runs cache-reuse --export runs.jsonl
```

`--export <file>` (or `--export=<file>`, given once) takes the runs from a file that `llm runs export` wrote
(run-export/v1, see [Exporting runs](#exporting-runs-llm-runs-export)) instead of the run store: the `run` of every envelope of kind `run`, while envelopes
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
