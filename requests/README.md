# Dynamic request-directory contract

This document is the authoritative contract for the dynamic request loader,
`completeRequest`, and `llm req`. The contract is sectioned so work-item records
can cite the exact behavior they implement. It is a source of truth for this
implementation batch; later work items may not silently change it.

## Authority and operator edit gate

The authoritative contract is `/home/michael/src/github/llm/requests/README.md`.
Any change to this file requires explicit human operator confirmation before the
change is made. Work-item agents may read and implement this contract, but they
must not revise it as an incidental part of runtime implementation, testing, or
validation. A requested contract change is a separate controlled documentation
action and must be recorded in
`/home/michael/src/github/llm/requests/decisions.md`.

The request that introduced the `x-llm-req-parameter` metadata decision is
recorded at `/home/michael/src/github/llm/.docs/work-items/WI-0023/work-item-request.md`.
WI-0023 specifies inline validation functions, and WI-0024 specifies the
schema-declared file-binding extension. Validation-function source is the only
request-asset content that is executed.

## Request bundle layout

Each configured request directory is a root: `requestsDirectory` (one path),
each entry of `requestDirectories` (an array of paths), or both. Each request is
one direct child directory of a root whose name is the request name, and a name
must exist in only one root:

```text
<request directory>/   # requestsDirectory or a requestDirectories entry
└── <request-name>/
    ├── <request-name>.defaults.json
    ├── <request-name>.prompt.md            # exactly one task source
    ├── <request-name>.task.json             # exactly one task source
    ├── <request-name>.prompt.system.md     # optional
    ├── <request-name>.taskSchema.json
    ├── <request-name>.parameters.schema.json
    ├── <request-name>.outputSchema.json
    └── <request-name>.variants.json         # optional, see Request variants
```

The loader recognizes the exact, case-sensitive filenames in this section. The
prefix must equal the containing request directory name. Unknown files are not
implicitly loaded as request configuration. Additional input files are supplied
through [Additional input files](#additional-input-files), not by adding
arbitrary asset suffixes.

## Asset mapping and optionality

| Asset | Required | Resulting request value | Format |
| --- | --- | --- | --- |
| `<request-name>.defaults.json` | No | Request settings and parameter defaults | JSON object |
| `<request-name>.prompt.md` | Exactly one task source | `LlmRequest.task` as text | UTF-8 Markdown |
| `<request-name>.task.json` | Exactly one task source | `LlmRequest.task` as JSON object | JSON object |
| `<request-name>.prompt.system.md` | No | `LlmRequest.systemPrompt` | UTF-8 text |
| `<request-name>.taskSchema.json` | Required when `task.json` exists; otherwise optional | `LlmRequest.taskSchema` | JSON Schema object |
| `<request-name>.parameters.schema.json` | No | Parameter grammar and validation | JSON Schema object |
| `<request-name>.outputSchema.json` | No | `LlmRequest.outputSchema` | JSON Schema object |
| `<request-name>.variants.json` | No | Named variants that override the assets and settings above, and optionally a policy that selects one | JSON object |

Exactly one of `prompt.md` and `task.json` must exist. Both present is an
ambiguous configuration error. Neither present is a missing-task error.

`prompt.md` becomes the complete string value of `LlmRequest.task`, including
Markdown and trailing newlines. `task.json` becomes the structured object value
of `LlmRequest.task`. When `task.json` is used, `taskSchema.json` is required and
validates the structured task before completion. A task schema is optional for a
text prompt, but if present it validates the resulting task value.

`<request-name>.prompt.system.md` is optional. When it exists, its complete UTF-8 text becomes
`LlmRequest.systemPrompt`. When it is absent, the request uses `systemPrompt: null`.
The provider adapter omits the system message when the value is null, or may use
the provider-specific fallback `You are a helpful assistant.` when the provider
explicitly requires a system prompt. The loader must not silently replace null
with a generic prompt.

The prompt text and the system prompt text of a request bundle are sent as text,
after placeholder substitution, and are never read as a file reference, also
when a text is the path of a file or looks like a path; a request given to
`complete` keeps that resolution for its `task` and `systemPrompt` strings.

Missing optional assets have no value and are not replaced with an empty object.
Missing required assets, both task sources present, malformed JSON, unreadable
assets, wrong-shaped assets, and invalid schemas fail before provider
invocation. The loader reports a bounded configuration/input error identifying
the request and asset kind without exposing secrets.

## Request defaults and parameter defaults

`<request-name>.defaults.json` is a JSON object with two separate namespaces:

```json
{
  "provider": "openrouter",
  "model": "openai/gpt-5.6-luna",
  "thinking": "high",
  "maxFailedAttempts": 3,
  "maxIterations": 3,
  "parameters": {
    "audience": "engineering"
  }
}
```

The supported request-setting keys are `provider`, `model`, `thinking`,
`maxFailedAttempts`, `maxIterations`, `maxProviderRetries`, and
`maxCorrectionRounds`. Without a `provider` setting, a
request uses the default `claude` provider. Without a `model` setting, it uses
that provider's default model: `sonnet` for claude and `openai/gpt-5.6-luna`
for openrouter. The bundled `summarize` request sets only `thinking`.
`llm summarize --provider openrouter` therefore uses `openai/gpt-5.6-luna`.
Before WI-0026 the request pinned `openai/gpt-5-nano`; pass
`--model openai/gpt-5-nano` to keep that model. The only parameter-default key is
`parameters`; its value must be an object. Unknown top-level settings and
credentials are rejected. Parameter defaults are validated against
`parameters.schema.json` together with caller-supplied values.

The limits `maxProviderRetries` and `maxCorrectionRounds`, each an integer from
0 through 10 and 0 when not set, opt a request in to more than one provider call. A request that sets neither limit makes one provider call.
Its `maxFailedAttempts` and `maxIterations` do not change that. They can be set
in `<request-name>.defaults.json`, in the `limits` of a variant and in
`CompleteRequestOptions.settings`; for each limit the caller's setting wins over
the chosen variant's, which wins over `defaults.json`.

With a limit, the single delegation of step 11 of [Processing
order](#processing-order) is up to 1 + `maxProviderRetries` +
`maxCorrectionRounds` provider calls, on one run record. A retry hands the
provider a rejected request again. A correction round sends an answer that does
not parse as JSON or does not satisfy the output schema, and holds no tool calls,
back with its validation error. Used-up retries reject with an `LlmFailure` of
code `ATTEMPTS_EXHAUSTED` whose cause is the last rejection; used-up correction
rounds reject with `OUTPUT_JSON_INVALID` or `OUTPUT_SCHEMA_VALIDATION_FAILED`.
An aborted signal stops further attempts. Budgets are checked once, before the
first attempt.

Request-setting precedence is runtime normalizer defaults, then values from
`defaults.json`, then explicit completion/CLI settings. Parameter precedence is
`defaults.parameters`, then the complete object supplied by `--parameters`,
then individual path assignments in command-line order. An explicit caller
value always overrides an asset default. Duplicate assignments and scalar/object
path conflicts are errors rather than last-write-wins behavior.

`defaults.json` may also hold `dataPolicy`, which is not a request setting and
not a variant input: it decides what the run records of the request store
beyond digests. It is an object with the required `storeContent` (`none`, the
default, `inputs`, `outputs` or `all`) and the optional `redact`, an array of
non-empty names of top-level parameters that are never stored:

```json
{ "dataPolicy": { "storeContent": "inputs", "redact": ["apiToken"] } }
```

`inputs` stores the constructed parameters without the redacted names, `outputs`
stores the returned content, and `all` stores both, in a run-record/v3 record;
`none` stores digests only. The member `dataPolicies` of the layered
`config.json` (`<working directory>/.config`, then `~/.llm`, then the
`LLM_CONFIG` directory) may set the policy per request name instead: its
`storeContent` replaces the bundle's, a later layer winning, and the bundle's
`redact` names stay redacted beside the configured ones. An invalid policy fails
with `CONFIGURATION_INVALID` before provider invocation.

## Parameter contract

The parameter schema defines the request-specific root namespace. Assignment
names use this dot/index path grammar:

```text
root
root.child
root.items[0]
root.items.0
root.map[key]
```

The implementation supports direct roots, nested objects, array indexes, map
keys, JSON object/array values, and one complete JSON object through
`--parameters`:

```text
llm req report --p-filters.owner michael --p-sections[0].title Overview
llm req deploy --p-metadata '{"environment":"test","region":"us-east-1"}'
llm req report \
  --parameters '{"audience":"engineering","sections":[{"title":"Status"}]}' \
  --p-audience public
```

Scalar values are converted according to the target schema. Objects and arrays
must be valid JSON. No shell expansion, JavaScript evaluation, or environment
expansion occurs. `parameter` is reserved as a root property and cannot be an
assignment path. Unknown roots, invalid indexes, sparse/negative indexes, empty
segments, duplicate assignments, and conflicts fail before substitution.

The complete parameter object is validated against
`<request-name>.parameters.schema.json` before any placeholder substitution.
Required properties, types, enums, array bounds, additional properties, nested
constraints, and supported parameter metadata are all part of this gate. A
request without a parameter schema accepts only an empty parameter object.

## x-llm-req-parameter metadata

`x-llm-req-parameter` is the supported JSON Schema extension namespace for
request-parameter metadata. It is declared inside
`<request-name>.parameters.schema.json` and supports two members: `file`, which
binds a parameter to `<files>`, and `validation`, which declares an inline
JavaScript validation function. Unknown members fail before provider
invocation.

### File bindings

The `file` property gives a parameter field file semantics
without coupling behavior to a request name; a request named `summarize` and a
request named `review` use the same materialization boundary when their schemas
declare the same binding.

The metadata shape is:

```json
{
  "x-llm-req-parameter": {
    "file": {
      "mode": "path",
      "type": "text/plain",
      "purpose": "Source files supplied to the request"
    }
  }
}
```

`file` is valid on a parameter schema node whose effective value is either one
non-empty string or an array of non-empty strings (`type: "array"` with
`items.type: "string"`). Array elements are materialized independently in their
JSON array order. Its fields are:

- `mode` is required and is either `path` or `content`.
- `type` is required and is a valid MIME type used for every materialized file.
- `purpose` is required and is copied to each resulting `ReferenceFile`.
- `name` is required for `content` and is the synthetic file name. It is not
  used for `path`; path-backed names use the existing stable relative-path
  naming rules. For array-valued `content` bindings, the zero-based element
  index is inserted before the extension (`content-0.txt`, `content-1.txt`).
- `encoding` is optional and is either `utf8` or `base64`; when absent, the
  existing MIME-based encoding default applies.

For example, the generic summarize request declares its two source modes as:

```js
{
  "properties": {
    "path": {
      "type": "string",
      "minLength": 1,
      "x-llm-req-parameter": {
        "file": {
          "mode": "path",
          "type": "text/plain",
          "purpose": "Files supplied for summarization"
        }
      }
    },
    "content": {
      "type": "string",
      "minLength": 1,
      "x-llm-req-parameter": {
        "file": {
          "mode": "content",
          "name": "content",
          "type": "text/plain",
          "purpose": "Content supplied for summarization"
        }
      }
    }
  },
  "oneOf": [
    { "required": ["path"] },
    { "required": ["content"] }
  ]
}
```

The parameter schema's ordinary JSON Schema constraints, including `oneOf`,
remain responsible for cardinality and value validation. In the example, an
empty object and an object containing both `path` and `content` are invalid.

Malformed `file` metadata fails before provider invocation.

### Validation functions

`validation` declares bespoke validation that JSON Schema cannot express. It may
appear on the parameter schema root, on any node reached through `properties`,
and on array `items`, where it runs once per element. It is rejected under every
other subschema keyword, such as `oneOf`, `anyOf`, `allOf`, `not`,
`if`/`then`/`else`, `contains`, `propertyNames`, `additionalProperties`,
`patternProperties`, `$defs`, or tuple-form `items`. It may share a node with
`file`. Schemas reached only through an external `$ref` are not inspected, so
declare validators in the parameter schema itself.

```json
{
  "x-llm-req-parameter": {
    "validation": {
      "function": "(value, context) => context.fs.isFile(value) || `not a file: ${value}`",
      "message": "Optional failure message used when the function returns false"
    }
  }
}
```

- `function` is required. It is a JavaScript function expression, either as one
  string or as an array of strings joined with newlines. It must compile and
  evaluate to a callable function, not a class, before any value is
  validated.
- `message` is optional and must be a non-empty string.
- `remediation` is optional and must be a non-empty string. It tells the user
  or agent how to fix the parameter when the function returns `false` or a
  string.
- No other members are accepted.

Each function is called as `fn(value, context)` after the complete parameter
object passes JSON Schema validation. Validators run in schema declaration
order: a node's own validator runs before its descendants. Values absent from
the resolved parameters are skipped. `context` is frozen and contains:

| Member | Value |
| --- | --- |
| `path` | Concrete parameter path, such as `sections[0].title`; `''` for the root. Property names that are not identifiers are quoted, as in `["a.b"]` |
| `value` | The validated value, the same as the first argument |
| `parameters` | A deep-frozen copy of the complete resolved parameter object |
| `schema` | A deep-frozen copy of the declaring schema node |
| `request` | `{ name, directory }` of the selected request bundle |
| `workingDirectory` | The application current working directory |
| `fs` | Read-only helpers that resolve relative paths from `workingDirectory` |

The `fs` helpers are `fs.resolve(path)`, `fs.exists(path)`, `fs.isFile(path)`,
`fs.isDirectory(path)`, and `fs.readText(path)`. `fs.readText` returns UTF-8
text from a regular file of at most 1048576 bytes.

The return value decides the outcome:

- `true` or `undefined` passes.
- `false` fails with `message`, or a default message, plus
  `validation.remediation` when it is declared.
- A non-empty string fails with that string as the message, plus
  `validation.remediation` when it is declared.
- A validation result object passes or fails as described in
  [Validation result objects](#validation-result-objects).
- A thrown error fails with the error's message.
- Any other result, including a promise or other thenable, is a configuration
  error. Validators must be synchronous.
- A promise that the function creates and that rejects without a handler
  fails validation with the rejection message. It does not surface as an
  unhandled rejection.

A failure stops the request before file materialization, placeholder
substitution, and provider invocation. The first failing validator stops
validation, but one validator may report several issues.

#### Validation result objects

A validation function can return a well-defined result object. Its errors tell
users and agents what is wrong with a parameter and how to fix it:

```json
{
  "valid": false,
  "errors": [
    {
      "message": "notes.md does not exist",
      "path": "path",
      "remediation": "Pass an existing file with --p-path <file>."
    }
  ]
}
```

- `valid` is a required boolean.
  - `valid: true` passes, and `errors` must then be absent or empty.
  - `valid: false` requires 1 to 20 entries in `errors`.
- Each entry in `errors` has:
  - `message` (required): a non-empty string saying what is wrong.
  - `path` (optional): the parameter path the error refers to. It defaults to
    the validator's `context.path`, and `''` names the root.
  - `remediation` (optional): a non-empty string saying how to fix it.
- No other members are accepted on the result, the `errors` array, or its
  entries.
- Text must contain visible characters. Whitespace-only text is a
  configuration error.
- Messages, remediations, and paths are sanitized: control characters are
  removed, recognizable secrets are redacted, and text is truncated to 500
  characters.
- The object is read through own data properties only. An accessor, an
  unknown member, or a wrong type is a configuration error naming the
  validator, and validator getters never run outside the timeout.

Every validator-driven failure raises `ParameterValidationFailure`, exported
from the package entry point. This covers result objects, `false`, strings,
thrown errors, and rejected promises. It extends `LlmFailure`, keeps code
`CONFIGURATION_INVALID` and phase `configuration`, and carries
`issues: { path, message, remediation? }[]`. Its `message` summarizes the first
issue, truncated to 500 characters, and always ends with the count of
remaining issues. Malformed metadata or results raise a plain
`LlmFailure` instead.

`llm req` writes one JSON error entry per issue:

```json
{
  "status": "configuration_error",
  "errors": [
    {
      "code": "CONFIGURATION_INVALID",
      "phase": "configuration",
      "message": "Request parameters are invalid. Validation of 'path' failed: notes.md does not exist",
      "parameterPath": "path",
      "remediation": "Pass an existing file with --p-path <file>."
    }
  ]
}
```

`parameterPath` is a request parameter path, not a file path. `remediation`
appears only when the validator supplied it.

Each call runs in a fresh `node:vm` context with a 1000 ms timeout that also
covers the context's promise jobs. The context has no `require`, `process`,
`module`, timers, or `fetch`, and string code generation (`eval`, `Function`)
is disabled. Returned and thrown values are inspected without running their
getters outside the timeout. Known Node limitation: when the timeout fires
inside a promise job while the host process tracks async context (for example
under `node:test` or with `AsyncLocalStorage`), Node 24 may abort the process
instead of reporting the timeout. The `llm` CLI is not affected. This isolation prevents
accidental use of Node APIs; it is not a security boundary. Treat request
bundles as trusted code with the same privileges as the `llm` process, and
only configure a `requestsDirectory` or `requestDirectories` entry whose
contents you trust.

## Processing order

Implementations must use this order and fail closed at each boundary:

1. Resolve the configured request directories through the existing shared
   configuration convention: `requestsDirectory` first, then each
   `requestDirectories` entry in order, keeping entries that resolve to the same
   directory once. Each must be an existing absolute directory; a malformed
   entry fails, naming its key or index.
2. Validate `<request-name>` and resolve exactly one direct child directory
   beneath one configured request directory. A name present in more than one
   directory fails as ambiguous, naming every matching directory. Parameter
   schemas resolve only within that directory.
3. Discover the exact assets in [Request bundle layout](#request-bundle-layout)
   and enforce the task-source, optionality, and schema rules in
   [Asset mapping and optionality](#asset-mapping-and-optionality).
4. Construct request settings and the complete parameter object using
   [Request defaults and parameter defaults](#request-defaults-and-parameter-defaults)
   and [Parameter contract](#parameter-contract).
5. Load and validate `<request-name>.parameters.schema.json` before parameter
   resolution. This asset cannot contain placeholders and is never substituted.
6. Resolve parameters, validate them against the parameter schema, and
   validate supported `x-llm-req-parameter.file` and
   `x-llm-req-parameter.validation` metadata. Malformed metadata fails here.
7. Run every `x-llm-req-parameter.validation.function` in schema declaration
   order, as described in [Validation functions](#validation-functions). A
   failing validator stops the request before file access.
8. Discover schema-declared `x-llm-req-parameter.file` bindings and materialize
   their resolved parameter values as reference files in deterministic schema
   declaration order. A `path` binding accepts a regular file or directory and
   uses the existing recursive file and symlink rules; each array element is
   processed in order. A `content` binding creates one temporary UTF-8 file
   with its declared name, or one indexed file per array element. File-binding
   temporary resources are owned by the completion operation and are cleaned up
   after provider delegation, including failure paths.
9. Apply `$${variableName}$$` substitution to every other recognized asset's raw
   content, including Markdown and JSON, before parsing or constructing the
   request.
10. Resolve explicit additional input files using
   [Additional input files](#additional-input-files), construct the existing
   `LlmRequest` with `REQUEST_SCHEMA`, and merge them after schema-declared files
   in deterministic order. Both file sources resolve from the application
   current working directory and are available to the existing prompt composer.
11. Delegate once to the existing `complete` function. Invalid configuration,
   parameters, metadata, validation functions, schemas, or substitutions
   produce zero provider calls.
12. Serialize through the existing raw/full response contract.

## Additional input files

Explicit additional input files are a library boundary. A `completeRequest`
caller may supply `files: readonly ReferenceFile[]`; each entry already carries
its stable name, path, MIME type, purpose, and optional encoding. Explicit files
add to the request; they do not replace the request task or request assets.
They are separate from schema-declared file bindings, may be combined with
them, and are merged after schema-declared files in caller order. With no
`files` option, explicit additional files are absent.

`llm req` has no separate explicit-file options. The CLI accepts only
`--parameters`, `--p-<path>` assignments, and the common output flags. A request
receives command-line files only when its parameter schema declares a parameter
with `x-llm-req-parameter.file`; for example, `--p-path` and `--p-content` are
file inputs for `summarize` only because
`requests/summarize/summarize.parameters.schema.json` declares those properties
as `path` and `content` file bindings. An unprefixed option that names a schema
parameter, such as `llm req summarize --path notes.md`, is rejected with a usage
error that suggests the `--p-` form. Any other unrecognized option is rejected.

A `mode: path` file binding accepts a regular file or a directory. A directory
is traversed recursively in deterministic sorted order. Regular files and final
symlink files are included; symlink directories are not traversed, broken links
are skipped, and a directly supplied symlink directory is rejected. Each
included file is attached to `LlmRequest.files` with a stable name, path, MIME
type, and purpose. Relative paths resolve from the application current working
directory. Absolute paths are also allowed. Explicit and schema-declared files
are not required to be contained within the request directory or repository;
request asset files remain subject to the request-directory safety rules.

A `mode: content` file binding creates one synthetic file with the declared
`name` and `purpose`. All files are passed to completion under `<files>` and are
available to the provider without being parsed as request assets.

## Placeholder substitution

The only placeholder syntax is exactly:

```text
$${variableName}$$
```

`variableName` is a parameter path using the grammar in
[Parameter contract](#parameter-contract). Missing paths, unresolved
placeholders, invalid paths, and unserializable values are bounded errors.
Near misses such as `${name}`, `$${name}`, and `$${name}$` remain ordinary text.

Strings are inserted as string data; numbers, booleans, and `null` use JSON
scalar text; objects and arrays use compact `JSON.stringify` output. Quotes,
dollar signs, newlines, and Unicode survive safely. Repeated and cross-file
placeholders resolve consistently. No unresolved placeholder reaches the
provider.

## Schema-declared files and library/CLI boundaries

Schema-declared file bindings are materialized by the shared request-completion
boundary, not by a request-name conditional in the CLI. The CLI's
`--p-<path> <value>` syntax strips only the `p-` transport prefix; the resulting
parameter path is validated against the request schema. If the target schema
node declares `x-llm-req-parameter.file`, `completeRequest` interprets the
resolved value according to that declaration and appends the resulting files to
`LlmRequest.files`.

The same behavior applies to every request name and to library callers of
`completeRequest`. The CLI and library therefore share parameter validation,
file materialization, path safety, ordering, temporary-resource cleanup, prompt
XML generation, and provider delegation. The parameter value itself is not
inserted into `<files>`; the materialized `ReferenceFile` content is.

The shared library API is:

```ts
interface CompleteRequestOptions {
  requestName: string;
  parameters?: string | Record<string, unknown>; // complete JSON object
  assignments?: readonly { path: string; value: string }[];
  files?: readonly ReferenceFile[]; // explicit additional files
  variant?: string; // named variant of <request-name>.variants.json
}

completeRequest(options: CompleteRequestOptions): Promise<CompleteRequestResult>
```

The function resolves `requestName` beneath the configured requests directory,
loads assets, applies the processing order, materializes schema-declared files,
merges explicit `files`, constructs a `ProviderCompletionRequest`, invokes
`provider.complete`, and returns that provider result together with the run fields
of the call (`runId`, `provider`, `model`, `startedAt`, `durationMs`, `usage` and
`cost`, as in the `llm/response/v2` schema). `files` are explicit
additional files resolved from application current working directory and are not
repository-contained. The CLI resolves the request directory and schema first,
parses dynamic parameters, then invokes
`completeRequest({ requestName, parameters, files, ... })`; it does not interpret
any request name specially.

The CLI form is:

```text
llm req <request-name> [--parameters <json>] [--p-<path> <value> ...] [--format=raw|full] [--variant <variant>] [--debug] [--dry-run]
```

Successful `--format=raw` output is the model output only. `--format=full`
prints the versioned response envelope. Errors are JSON in either format and
use existing nonzero exit conventions. Parameter validation failures add
`parameterPath` and `remediation` fields to their error entries, as described in
[Validation result objects](#validation-result-objects).

`llm req`, `llm summarize` and `completeRequest` append one run record per call,
a failed or rejected call included, as the repository `README.md` describes
under "Run records"; the record holds digests and never parameter values or file
content. They accept `--tag key=value` (`tags` in the library), which the run
record carries. The result of `completeRequest` holds `errors`, which is empty
unless the run record could not be written; a call that rejects still rejects
with its own error.

With `--dry-run`, `llm req` resolves the request without calling the provider,
prints the resolved variant with its digest as one JSON document, and exits 0.
Parameter construction and validation, placeholder substitution, and
task-schema validation still run and fail as in a run. The dry-run stops short
of the file materialization and provider steps of [Processing
order](#processing-order): it does not read or create the files of file
bindings. The variant holds the prompt template, system prompt, and output
schema before substitution, the task schema before substitution when the request
has one, the provider, model, thinking level, tool definitions, and limits, and
no parameter value. The task schema is the variant member `taskSchema` and is
hashed when the request has one: the digest of a request without a task schema
is unchanged, while the digest of a request with one differs from the digest
computed before the task schema became a member, so its run records stored
before and after carry different digests. The limits `maxProviderRetries` and
`maxCorrectionRounds` are hashed into the digest only when one of them is 1 or more,
and such a request prints a `variant/v4` document
(`schemas/variant/v4/variant.schema.json`). Otherwise, for a request without a task schema
the document conforms to `schemas/variant/v1/variant.schema.json`, or, with a
variants file, is the `variant/v2` document of [Request
variants](#request-variants); for a request with a task schema it is the
`variant/v3` document (`schemas/variant/v3/variant.schema.json`). The repository
`README.md` defines the canonical serialization behind the digest. `llm req`
accepts `--dry-run` in
addition to the options listed under
[Additional input files](#additional-input-files).

Budgets in the layered `config.json` (`budgets`, global or for one request name;
the repository `README.md` describes them under "Budgets") can refuse `llm req`,
`llm summarize` and `completeRequest` before the provider is called: such a call
makes no provider call and is recorded with the status `budget_exceeded`. `llm req`
prints a JSON error object with the status `budget_exceeded` and the error code
`BUDGET_EXCEEDED` on stderr and exits 1, and `completeRequest` rejects with an
`LlmFailure` of the code `BUDGET_EXCEEDED`.

## Request variants

A request bundle may declare named variants in the optional asset
`<request-name>.variants.json`. It is read when the request is resolved (a run and
`--dry-run`), never when a request directory is only loaded for the request
listing or for `llm req <request-name> -h`, and it validates against
`schemas/request-variants/v1/request-variants.schema.json`
(`https://schemas.handschuh.dev/llm/request-variants/v1`), or, for a file that
declares a `policy`, `schemas/request-variants/v2/request-variants.schema.json`
(`https://schemas.handschuh.dev/llm/request-variants/v2`), or, for a file whose
variants set `maxProviderRetries` or `maxCorrectionRounds`,
`schemas/request-variants/v3/request-variants.schema.json`
(`https://schemas.handschuh.dev/llm/request-variants/v3`): a closed object with
`schema`, `default` (the name of one declared variant) and `variants` (at least
one, keyed by name), and in v2 and v3 the required `policy`.

A variant is a closed object whose optional members override the bundle; a member
it omits keeps the bundle's value, so `{}` asks as the bundle does:

| Member | Overrides |
| --- | --- |
| `promptFile` | the task source, `<request-name>.prompt.md` or `<request-name>.task.json`, read with the kind of the bundle's own task source |
| `systemPromptFile` | `<request-name>.prompt.system.md` |
| `outputSchemaFile` | `<request-name>.outputSchema.json` |
| `provider`, `model`, `thinking` | the same settings of `<request-name>.defaults.json` |
| `tools` | tool definitions in the shape of `tool-definition/v1`; with a tool limit they become the request's `toolOptions`, without `autoInvoke` |
| `limits` | `maxFailedAttempts`, `maxIterations`, `maxToolRounds`, `maxToolCalls`, and in v3 `maxProviderRetries`, `maxCorrectionRounds` |

Each file member names a file directly in the request's bundle directory (no path
separator, not `.` or `..`) and is loaded with the rules of the asset it replaces.
Settings resolve as defaults first, then the variant, then the explicit settings
of the caller (`CompleteRequestOptions.settings`), which still win.

`--variant <variant>` and `CompleteRequestOptions.variant` choose a variant by
name; without a choice the `default` variant is used. `--variant` without a value
is a usage error. A name the bundle does not declare (any name, for a bundle
without a variants file) is a `configuration_error` (an `LlmFailure` of code
`CONFIGURATION_INVALID`) that names the unknown name and every declared variant
or says that the request declares none; a variants file that does not validate,
whose `default` names no declared variant, or whose chosen variant names a file
that cannot be loaded fails the same way. Each fails before any provider call.

For a bundle with a variants file and no task schema, `--dry-run` prints the
chosen variant as a `variant/v2` document
(`schemas/variant/v2/variant.schema.json`): the members of `variant/v1` plus
`name`, the chosen variant's name. A bundle that has a task schema prints a
`variant/v3` document (`schemas/variant/v3/variant.schema.json`) instead, with
or without a variants file: the members of `variant/v1` plus `taskSchema`, and
`name` exactly when the bundle has a variants file. The digest is
`variantDigest` of the chosen variant's resolved inputs and does not include the
name. The run record that `completeRequest` appends carries `variant.name`
beside `variant.digest`; a bundle without a variants file records no
`variant.name`, and prints `variant/v1` when it also has no task schema. A request
whose `maxProviderRetries` or `maxCorrectionRounds` is 1 or more prints a
`variant/v4` document (`schemas/variant/v4/variant.schema.json`) in place of any
of these: those two members join `limits`, with `name` and `taskSchema` as above.

The `policy` of a request-variants/v2 or v3 file selects the variant when the caller
names none: `{ "type": "fixed" }` selects `default` (as a request-variants/v1
file does), and `{ "type": "split", "weights": { "<variant>": <weight> } }` selects
one variant that `weights` names at random, with a probability proportional to its
weight (a non-negative integer); a variant of weight 0 is never selected by the
policy, and each call that selects by `split` draws a new seed. An explicit
`--variant` or `CompleteRequestOptions.variant` always wins over the policy. A
`split` that names a variant the file does not declare, whose weights are all 0,
or a v2 or v3 file without a `policy` is a `configuration_error` before any provider call.

For a bundle with a variants file the run record is a `run-record/v2` document
(`schemas/run-record/v2/run-record.schema.json`) whose `variant.selection`
(`explicit`, `fixed` or `split`) notes how `variant.name` was chosen; every other
record stays `run-record/v1`.

`llm variant promote <request-name> <variant>` makes a variant the default: it
rewrites the variants file so that `default` is the variant and a `split` policy
becomes `fixed`, and prints a `variant-promotion/v1` document
(`schemas/variant-promotion/v1/variant-promotion.schema.json`) with the variant
digests before and after. It leaves the run store and every variant digest
unchanged.

## Prompt, schema, and summarize compatibility

Dynamic requests preserve the existing `LlmRequest` boundary:

```ts
{
  schema: REQUEST_SCHEMA,
  task: promptMdTextOrTaskJson,
  systemPrompt: promptSystemMdTextOrNull,
  taskSchema?: parsedTaskSchema,
  files?: sourceFiles,
  outputSchema?: parsedOutputSchema,
  provider?: defaults.provider,
  model?: defaults.model,
  thinking?: defaults.thinking,
  maxFailedAttempts?: defaults.maxFailedAttempts,
  maxIterations?: defaults.maxIterations,
}
```

The `requests/summarize/summarize.parameters.schema.json` asset declares
`path` and `content` file bindings with an exclusive `oneOf` source contract.
The generic form is:

```text
llm req summarize --p-path <path> [--format=raw|full]
llm req summarize --p-content <text> [--format=raw|full]
```

The resulting parameter object contains `path` or `content` without the `p-`
prefix. The shared materializer turns that value into the request's `<files>`
collection. No summarize-specific branch is permitted in the generic request
loader or completion boundary.

The existing `llm summarize` command remains valid without a system-prompt
asset. It is a compatibility adapter over `llm req summarize`, not a separate
implementation. The adapter owns only the legacy command spelling:

| `llm summarize` option | Generic request input |
| --- | --- |
| `--path <path>` | parameter `{ "path": "<path>" }` |
| `--content <text>` | parameter `{ "content": "<text>" }` |
| `--provider <provider>` | request setting `provider` |
| `--model <model>` | request setting `model` |
| `--thinking <thinking>` | request setting `thinking` |
| `--format=raw\|full`, `--debug` | the same `llm req` output and debug flags |

Exactly one of `--path` and `--content` is required, and each option may appear
once. The adapter resolves `summarize` from the configured `requestsDirectory`
and `requestDirectories` and delegates to
the same request command and `completeRequest` boundary as
`llm req summarize`. Request loading, parameter validation, recursive directory
and symlink handling, file materialization, prompt composition, provider
delegation, and raw/full/error output are therefore identical to the generic
form. Legacy `--provider`, `--model`, and `--thinking` values are explicit
settings and override `summarize.defaults.json`. The summarize prompt, output
schema, and defaults come only from `requests/summarize/`; the adapter adds no
prompt text, system prompt, or source handling of its own.

## Request-name and filesystem safety

Request names are selectors, not paths. The loader rejects absolute paths,
traversal, path separators, empty names, missing directories, symlinked
directories, non-directory targets, and assets outside the selected request
directory. Request asset loading rejects `.env`, `.env.*`, `credentials/`, and
`secrets/` paths. Additional `LlmRequest.files` inputs are intentionally exempt
from repository/request-directory containment and resolve from application CWD.

The loader does not execute shell text, module paths, templates, or provider
configuration found in an asset. The only JavaScript executed from a request
bundle is `x-llm-req-parameter.validation.function` source, run as described in
[Validation functions](#validation-functions). That isolation is not a security
boundary, so a request bundle is trusted code. Error messages are bounded and sanitized through the existing error
boundary.

## Work-item contract references and edit gate

Every WI-0015 through WI-0022 work-item record and every associated task must
cite the exact section(s) it implements. The authoritative section mapping is:

| Work item | Required contract sections |
| --- | --- |
| WI-0015 | [Request bundle layout](#request-bundle-layout), [Asset mapping and optionality](#asset-mapping-and-optionality), [Processing order](#processing-order), [Request-name and filesystem safety](#request-name-and-filesystem-safety) |
| WI-0016 | [Request defaults and parameter defaults](#request-defaults-and-parameter-defaults), [Parameter contract](#parameter-contract), [x-llm-req-parameter metadata](#x-llm-req-parameter-metadata) |
| WI-0017 | [Placeholder substitution](#placeholder-substitution), [Processing order](#processing-order) |
| WI-0018 | [Schema-declared files and library/CLI boundaries](#schema-declared-files-and-librarycli-boundaries), [Prompt, schema, and summarize compatibility](#prompt-schema-and-summarize-compatibility), [Additional input files](#additional-input-files) |
| WI-0019 | [Schema-declared files and library/CLI boundaries](#schema-declared-files-and-librarycli-boundaries), [Parameter contract](#parameter-contract) |
| WI-0020 | [Additional input files](#additional-input-files), [Schema-declared files and library/CLI boundaries](#schema-declared-files-and-librarycli-boundaries), [Request-name and filesystem safety](#request-name-and-filesystem-safety) |
| WI-0021 | [Prompt, schema, and summarize compatibility](#prompt-schema-and-summarize-compatibility), [Additional input files](#additional-input-files) |
| WI-0022 | [Work-item validation gates](#work-item-validation-gates), [Evidence boundary](#evidence-boundary) |
| WI-0023 | [x-llm-req-parameter metadata](#x-llm-req-parameter-metadata), [Processing order](#processing-order), [Request-name and filesystem safety](#request-name-and-filesystem-safety), [Evidence boundary](#evidence-boundary) |
| WI-0024 | [x-llm-req-parameter metadata](#x-llm-req-parameter-metadata), [Schema-declared files and library/CLI boundaries](#schema-declared-files-and-librarycli-boundaries), [Additional input files](#additional-input-files), [Prompt, schema, and summarize compatibility](#prompt-schema-and-summarize-compatibility), [Request-name and filesystem safety](#request-name-and-filesystem-safety) |

Explicit human operator confirmation is required before any work-item or task
modifies this README. This gate applies even when the modification is intended
to clarify an implementation. Contract changes require explicit human operator
confirmation. Work-item agents may persist implementation,
validation, review, and completion evidence in their governed task records and
may commit those records according to repository governance.

## Work-item validation gates

Each work item is a mandatory gate in order. Before the next work item may begin,
the current work item must have a passing validation task and a passing full
repository suite. The required package gate is:

```text
npm run typecheck && npm test && npm run build && git diff --check
```

`npm test` means the entire repository test suite, not only a focused selector.
Focused tests are additional evidence and do not replace the full suite. The
validation task must record the full-suite command, its passing result, and any
limitations. A failed or unrun full suite blocks continuation to the next work
item. After the package gate, run `sdlc work-item validate --work-item WI-####`
for the current work item and preserve its result before continuing.

## Evidence boundary

The contract and work-item records define provider-free implementation and
validation evidence. They do not establish authenticated provider availability,
deployment, publication, production readiness, or external service behavior.
No credentials may be committed. Validation-function evidence is provider-free
and local. It does not establish that the `node:vm` isolation is a security
sandbox.
