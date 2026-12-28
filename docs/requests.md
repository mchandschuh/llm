# Named requests

Request bundles run by `llm req`, their parameters, variants and variant digest.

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

The function returns `true` to accept, or `false` or a failure message to reject. It can also return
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
parameter validation, file materialization, and, unless the request sets an
attempt limit (see [Retry and correction](#retry-and-correction)), single
provider delegation:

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

[`requests/README.md`](../requests/README.md) is the authoritative contract for
request bundles, parameters, placeholder substitution, and file bindings.

## Naming requests

All configured request directories share one namespace, and a name in two
directories is an error. When you add a request to a repository's request
directory, prefix its name with the owning repository name, followed by a
hyphen. For example, the sdlc repository's request that expands a work item is
`sdlc-work-item-expand`, not `work-item-expand`. Leave a name unprefixed only
when the request's purpose is truly general and not tied to one repository,
such as `summarize`. If a repository cannot use its own name, choose another
unique prefix and use it for all of that repository's requests.

## Retry and correction

A request that sets neither limit makes one provider call. Its
`maxFailedAttempts` and `maxIterations` do not change that. Two limits opt a
request in to more, each an integer from 0 through 10 and 0 when not set:

- `maxProviderRetries`: a provider request that rejects is handed to the
  provider again. When the retries are used up the call rejects with an
  `LlmFailure` of code `ATTEMPTS_EXHAUSTED` whose cause is the last rejection.
- `maxCorrectionRounds`: for a request with an output schema, an answer that
  does not parse as JSON or does not satisfy that schema, and holds no tool
  calls, is sent back with its validation error. When the rounds are used up the
  call rejects with `OUTPUT_JSON_INVALID` or `OUTPUT_SCHEMA_VALIDATION_FAILED`.

They can be set in `<request-name>.defaults.json`, in the `limits` of a variant
of a request-variants/v3 file (see [Request variants](#request-variants)) and in
`CompleteRequestOptions.settings`; for each limit the caller's setting wins over
the chosen variant's, which wins over `defaults.json`. `llm req` has no option
for them, and it reports a used-up limit as it reports any other failed call,
with status `configuration_error`. A limit that a bundle sets also applies to
every case run of `llm eval`.

With a limit, one call makes up to 1 + `maxProviderRetries` +
`maxCorrectionRounds` provider calls and appends one run record, whose
`attempts`, `failedAttempts` and `correctionRetries` count them. An aborted
signal stops further attempts. Budgets are checked once, before the first
attempt, and every attempt carries the whole allowance of that check.

In the response that `llm req <request-name> --format=full` prints,
`failedAttempts` is the number of provider requests of the call that rejected,
and `iterations` is the number that were answered: `attempts` minus
`failedAttempts` of the run record. An answer that was sent back for correction
is counted in `iterations`. `iterations` is at most 10, the maximum that
response/v3 allows: a call with 11 answers, which `maxCorrectionRounds` 10
permits, prints 10, while its run record counts all of them.

## Variant digest and `--dry-run`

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

For a request without a task schema, without a variants file and without an
attempt limit the document conforms to
[`schemas/variant/v1/variant.schema.json`](../schemas/variant/v1/variant.schema.json).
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
| `limits` | `maxFailedAttempts` and `maxIterations` (3 and 3 by default), and the tool-round limits `maxToolRounds` and `maxToolCalls`, `null` when no tool options are given; `maxProviderRetries` and `maxCorrectionRounds`, both present only when one of them is 1 or more |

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

The limits `maxProviderRetries` and `maxCorrectionRounds` are hashed into the
digest only when one of them is 1 or more, so the digest of a request without
them is unchanged. A request with such a limit prints a variant/v4 document
([`schemas/variant/v4/variant.schema.json`](../schemas/variant/v4/variant.schema.json),
`https://schemas.handschuh.dev/llm/variant/v4`): the members above with all six
limits, `taskSchema` when the request has one, and `name` when it has a variants
file.

A request that has a task schema and no attempt limit prints a variant/v3 document
([`schemas/variant/v3/variant.schema.json`](../schemas/variant/v3/variant.schema.json),
`https://schemas.handschuh.dev/llm/variant/v3`), with or without a variants
file: the members above with `taskSchema`, and `name`, the chosen variant's
name, exactly when the request has a variants file. For a request without a task
schema or an attempt limit and with a variants file the document is the variant/v2 document of
"Request variants" below, which adds `name`. The name is never hashed.

The digest of a request without a task schema and without an attempt limit is
unchanged: it is the digest llm computed before the task schema became a member. The digest of a request with a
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
`taskSchema` is not hashed. The attempt limits `maxProviderRetries` and
`maxCorrectionRounds` are not hashed when both are omitted or 0; when one of
them is 1 or more, the other, if omitted, is hashed as 0. The package also exports the `RequestVariant` type
of the printed document and the `VARIANT_SCHEMA` constant:

```ts
import { variantDigest, VARIANT_SCHEMA, type RequestVariant } from '@mchandschuh/llm';
```

## Request variants

A request bundle may declare named variants in the optional asset
`<request-name>.variants.json`, which conforms to
[`schemas/request-variants/v1/request-variants.schema.json`](../schemas/request-variants/v1/request-variants.schema.json).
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
| `limits` | `maxFailedAttempts`, `maxIterations`, `maxToolRounds`, `maxToolCalls`, and in request-variants/v3 `maxProviderRetries`, `maxCorrectionRounds` |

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

For a bundle with a variants file, no task schema and no attempt limit, `--dry-run` prints the
chosen variant as a document of
[`schemas/variant/v2/variant.schema.json`](../schemas/variant/v2/variant.schema.json):
the members of variant/v1, `schema` being the variant/v2 identifier
(`https://schemas.handschuh.dev/llm/variant/v2`), plus `name`, the chosen
variant's name. The variant inputs are the chosen variant's resolved values,
and `digest` is `variantDigest` of them; the name is not hashed, so the digest
of the `base` variant above equals the digest of the same bundle without a
variants file. A bundle without a variants file prints variant/v1 as before. A
bundle that has a task schema prints variant/v3 in both cases, and a request
with an attempt limit prints variant/v4 in place of any of these (see "Variant
digest and `--dry-run`").
The run record that `completeRequest` appends carries `variant.name` beside
`variant.digest` for such a bundle, the default variant included.

```ts
import { completeRequest } from '@mchandschuh/llm';

const result = await completeRequest({ requestName: 'report', variant: 'brief' });
```

### Attempt limits in a variants file

A variants file whose variants set `maxProviderRetries` or `maxCorrectionRounds`
conforms to
[`schemas/request-variants/v3/request-variants.schema.json`](../schemas/request-variants/v3/request-variants.schema.json)
(`https://schemas.handschuh.dev/llm/request-variants/v3`): request-variants/v2,
its required `policy` included, with those two members added to the `limits` of a
variant.

### Selection policies

A variants file may declare how the variant is selected when the caller names
none. A file with a `policy` conforms to
[`schemas/request-variants/v2/request-variants.schema.json`](../schemas/request-variants/v2/request-variants.schema.json)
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
  weights are all 0, or a request-variants/v2 or v3 file without a `policy`, fails with
  a `configuration_error` before any provider call, like any invalid variants
  file. The selection applies to the run and to `--dry-run` alike.

A record that `completeRequest` appends for a bundle with a variants file is a
document of
[`schemas/run-record/v2/run-record.schema.json`](../schemas/run-record/v2/run-record.schema.json):
run-record/v1 plus `variant.selection`, which notes how `variant.name` was
chosen: `explicit` when the caller named the variant, otherwise the type of the
policy that selected it (`fixed`, `split`). `variant.name` and `variant.selection`
are present together. Every other record, a bundle without a variants file
included, stays a run-record/v1 document unless its request's data policy stores
content (run-record/v3, see [Data policies](run-records.md#data-policies)), and the `jsonl` run store accepts
every version.

`llm variant promote <request-name> <variant>` makes a variant the default:

```bash
llm variant promote report challenger
```

It rewrites the variants file of the request that `llm req <request-name>`
loads: `default` becomes `<variant>`, a `split` policy is reset to
`{ "type": "fixed" }`, a request-variants/v1 file stays a v1 document, and every
other member keeps its value. It prints one JSON document of
[`schemas/variant-promotion/v1/variant-promotion.schema.json`](../schemas/variant-promotion/v1/variant-promotion.schema.json)
with `schema`, `request`, and `before` and `after`, each `{ name, digest }`: the
variant that was the default and the promoted one, with the variant digests
that `llm req <request-name> --dry-run --variant <name>` prints. The digests are
resolved without parameter values, so the command takes none. A promotion neither
reads nor writes the run store and changes no variant's digest, so earlier records
keep theirs. An undeclared variant, a bundle without a variants file, a request
that no configured directory holds and an invalid variants file each exit 1 with a
`configuration_error` on stderr, print nothing on stdout and leave the file
unchanged; a missing or extra argument is a usage error (exit 2).
