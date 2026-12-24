# Evaluation sets

Fixed cases that a request bundle ships, and how `llm eval` grades them.

## Evaluation sets: `llm eval`

A request bundle may ship fixed evaluation cases: the directory
`<request-name>.eval/` in its bundle directory, with one file `<case-id>.json` for
each case (the case ID is the file name without `.json`). Each file conforms to
[`schemas/eval-case/v1/eval-case.schema.json`](../schemas/eval-case/v1/eval-case.schema.json)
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
not yield a numeric `score` (see [The evaluator grader](#the-evaluator-grader)); a `--case` that names no case; a `--variant` the request does not
declare; each found before any provider call or run record; and a run record or
`eval.pass` signal that cannot be written, which stops the evaluation at that case.
A missing request name, a `--variant` or `--case` without a value and an unknown
option are usage errors (exit 2) that run nothing. `eval` as the first argument
always selects this command. The evaluation is not a library API and there is no
JSON report; read the records and signals from the run store.

### The evaluator grader

A case file may instead name
[`schemas/eval-case/v2/eval-case.schema.json`](../schemas/eval-case/v2/eval-case.schema.json)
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
