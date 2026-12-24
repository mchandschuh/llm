---
version: 1
updated: 2026-12-23
owner: Michael Handschuh
---

# llm: guidelines

## Vision

### Now

llm is a provider-agnostic structured LLM completion CLI and Node.js library. It
runs one-shot prompts, chat and named request bundles through the Claude Code
CLI or OpenRouter, and runs an agent as a bounded tool loop over a workspace.
Every completion appends a schema-validated run record to a run store. Runs can
be listed, summarized and exported, and can carry quality signals. Requests can
declare variants and ship evaluation cases, and budgets can refuse a run before
the provider is called.

### Direction

llm is a harness for well-defined requests: units of inference that are easy to
configure, run, monitor, evolve and measure. Every request has a declared
contract, and every run of it produces a durable record of what it cost, how
long it took, whether it succeeded and how good the result was. That data feeds
optimizers outside llm, which propose cheaper or better variants of a request,
measure them against the same records and promote the winners. llm stays
domain-neutral: its consumers bring their own requests, schemas and judgments of
quality, with sdlc first and then other domains.

## Scope

- SCOPE-1: Configuring requests: layered configuration files, request bundles and
  their defaults, variants and selection policies, and budgets.
- SCOPE-2: Running requests: the commands and library calls that run a
  completion, a request or an agent (`llm req`, `completeRequest`, `llm agent`),
  each call returning its run ID.
- SCOPE-3: Monitoring runs: listing and filtering runs, and summaries by request,
  variant, model and tag over a time range (count, failure rate, tokens, cost,
  latency percentiles and quality).
- SCOPE-4: Measuring runs: run records with usage and cost, quality signals and
  evaluation sets.
- SCOPE-5: Evolving requests: defining a variant as configuration, comparing
  variants on the same records and evaluation sets, and promoting a variant to
  the default while every earlier variant keeps its identity.
- SCOPE-6: Exporting runs and signals as JSON lines with a published schema, so
  that an external optimizer can read them and write back proposed variants.
- SCOPE-7: Limiting spend: budgets per call, per request and per period that
  refuse a run before the provider is called.
- SCOPE-8: Agents: a request with tools (a system prompt, a tool set, a command
  allowlist and round limits) running a bounded loop over a sandboxed workspace,
  every round recorded with the parent run.
- SCOPE-9: Keeping data between calls: chat and agent sessions, run records and
  signals, and the pluggable stores that hold them.
- SCOPE-10: Using llm from other programs: the library API, a supported way to
  consume the package, and the exported scripted provider for consumers' tests.
- SCOPE-11: Structured output validated against caller schemas, with correction
  retries, and the providers that serve it.

## Bounds

- BOUND-1: An interactive assistant, or a replacement for Claude Code as a
  person's tool.
- BOUND-2: An optimizer inside llm: llm records, selects and promotes, and does
  not decide what to try next.
- BOUND-3: Domain logic, prompts or schemas for any consumer's process.
- BOUND-4: A hosted service or remote telemetry; storage is local unless a
  consumer plugs in another store.
- BOUND-5: Providers for their own sake; a provider is added when a consumer
  needs it.

## Constraints

- CONSTRAINT-1: Persistence: one small interface per kind of data, owned by the
  repository that owns the data.
- CONSTRAINT-2: Persistence: no file path, line number or SQL in an interface,
  record or error.
- CONSTRAINT-3: Persistence: every write carries an identifier chosen by the
  caller, so a repeated write is harmless.
- CONSTRAINT-4: Persistence: data that changes carries a version, and a
  conflicting save is a distinct error.
- CONSTRAINT-5: Persistence: each interface ships an in-memory implementation and
  one shared test suite that every implementation must pass.
- CONSTRAINT-6: Observability: every run has an identifier and links to the
  identifiers beneath it.
- CONSTRAINT-7: Observability: events carry no content.
- CONSTRAINT-8: Observability: content (prompts, outputs, transcripts) leaves the
  process only through an interface a host opted into.
- CONSTRAINT-9: Observability: a missing cost is recorded as unknown, never as 0.

## Roadmap

### Now

### Next

- ROADMAP-1: The first sdlc step backed by llm, with quality signals from sdlc's
  review.

### Later

- ROADMAP-2: Other domains as consumers, after sdlc.

### Not planned

## Change log

- v1 (2026-12-23): First version, written from `.docs/vision.md`, `README.md` and
  the persistence and observability rules of the WI-0068 request.
