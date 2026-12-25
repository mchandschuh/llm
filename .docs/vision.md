# llm vision

Status: draft, 2026-11-29. This document states where the llm package is going and why. README.md,
SKILL.md, and requests/README.md stay the authoritative contracts for what is implemented today; work
items under `.docs/work-items/` carry each change.

`.docs/repository-guidelines.md` is what sdlc checks requests against.

## Thesis

llm is a harness for **well-defined requests**: units of inference that are easy to configure, run,
monitor, evolve, and measure. Every request has a declared contract (parameters, task, output schema,
settings), and every run of it produces a durable, schema-validated record of what it cost, how long
it took, whether it succeeded, and how good the result was.

That data is the product as much as the completions are. It feeds optimizers, including evolutionary
algorithms, that propose cheaper or better variants of a request (prompt, model, provider, thinking
level, tool set, decomposition), measure them against the same records, and promote the winners. The
harness itself does not contain the optimizer. It makes optimizing possible by:

- giving every request and variant a stable identity;
- recording every run the same way, whatever the domain;
- accepting quality signals that arrive later from whoever can judge the result;
- letting variants be defined, selected, compared, and promoted as configuration, not code.

The harness has to stay solid as it grows: versioned contracts, explicit extension points, and no
domain knowledge baked in.

## Who uses it

llm is domain-neutral. Its consumers bring their own requests, schemas, and judgments of quality:

| Domain | Example requests | Example quality signal |
| --- | --- | --- |
| Software development (sdlc, first consumer) | scope a work item, plan tasks, review a diff | strategy review accepted; review found no high findings; rework rounds |
| Quantitative finance | summarize filings, extract structured events, critique a strategy | extraction accuracy against labeled data; backtest outcome |
| Personal life optimization and tracking | classify journal entries, plan a week, summarize habits | user rating; plan followed; goal progress |

Each consumer keeps its requests in its own repository (a request directory listed in its
configuration) and reports quality from its own process. llm never learns what a "work item", a
"backtest", or a "habit" is.

## Core concepts

### Request (exists)

A request bundle is a directory: task (`prompt.md` or `task.json`), parameter schema, defaults,
optional system prompt and output schema (requests/README.md). Request directories are layered from
configuration, and a name resolving in two directories is an error.

### Variant (new)

A variant is one concrete configuration of a request: the resolved prompt text, system prompt, output
schema, provider, model, thinking level, tools, and limits. Its identity is a digest of those resolved
inputs, so two runs with the same digest were asked the same question in the same way. Variants are
what an optimizer mutates and compares. A request may declare several named variants and a selection
policy (fixed, champion/challenger split, explicit choice per call), all as configuration.

### Run record (new)

Every completion, request run, and agent run appends one record, defined by a versioned schema:

- identity: run ID, request name, request directory, variant digest, parent run (for agent rounds and
  decomposed requests), caller-supplied tags (consumer, work item, experiment);
- inputs: digest of the parameters and files; content only when the request's data policy allows it;
- execution: provider, model, attempts and correction retries, tool rounds and calls, stop reason,
  start time, wall time;
- cost: input, output, and cache tokens, and cost in currency when the provider reports it, with a
  flag saying whether a figure is reported, estimated, or unknown;
- outcome: status, schema validity, error codes;
- quality: scores attached later (below).

Records go to a pluggable run store, in the same way chat sessions do. The default is local
append-only JSON lines. Records are never edited; a later fact (a score, a correction) is a new record
that points to the run.

### Quality signal (new)

Quality usually becomes known after the run, by someone else: an sdlc reviewer, a backtest, a person.
A signal is a record attached to a run ID with a named metric, a value, its source (deterministic
check, evaluator request, consumer process, person), and a time. The CLI and library take signals
(for example `llm feedback <run-id> --metric accepted --value 1`), so a consumer only needs the run ID
that llm returned. Schema validity and parameter validation are free deterministic signals. An
evaluator can itself be a request (an LLM judge), whose own runs are recorded and measured.

### Evaluation set (new)

A request can ship fixed cases: parameter sets with expected results or graders. `llm eval <request>`
runs each case against one or more variants and records ordinary runs and signals tagged with the
evaluation, so offline comparison and live monitoring use the same data.

### Agent (planned)

An agent is a request with tools: a system prompt, a tool set, command allowlist, and round limits,
running a bounded loop over a sandboxed workspace. Every round is part of the parent run record, so
agent cost and quality are measured like any other request.

## What the harness must expose

| Capability | Interface |
| --- | --- |
| Configure | Layered config.json (exists), request bundles and their defaults (exist), variants and selection policies, budgets |
| Run | `llm req`, `completeRequest` (exist), `llm agent`, every call returning its run ID |
| Monitor | `llm runs` to list and filter runs; summaries by request, variant, model, and tag over a time range: count, failure rate, tokens, cost, latency percentiles, quality |
| Measure | Run records with usage and cost; quality signals; evaluation sets |
| Evolve | Define a variant as configuration; compare variants on the same records and evaluation sets; promote a variant to the default; keep every earlier variant's identity so history stays comparable |
| Export | Runs and signals as JSON lines with a published schema, so an external optimizer can read them and write back proposed variants |
| Limit | Budgets per call, per request, and per period, which refuse a run before the provider is called |

## Principles

- **Contracts first.** Requests, responses, run records, signals, traces, and tool calls all have
  versioned schemas. A new field is a new schema version; consumers and stored data never break
  silently.
- **Measure everything the same way.** No run goes unrecorded, whatever its entry point: CLI,
  library, agent round, or evaluation.
- **Deterministic around the inference.** Loading, validation, variant selection, sandboxing, limits,
  budgets, and storage are plain code with tests; only the provider call varies.
- **Optimizers live outside.** llm records, selects, and promotes; it does not decide what to try
  next. An evolutionary optimizer is a consumer of the exported data, possibly in its own repository.
- **Data stays where the person wants it.** Personal and financial requests carry sensitive inputs.
  Run records store digests by default; storing content is a per-request policy. Stores are local by
  default; retention and redaction are configuration. Nothing is sent anywhere except to the chosen
  provider.
- **Provider-free tests.** `npm test` never calls a real provider; live checks stay behind
  `npm run test:live:*`. Consumers get an exported scripted provider for their own tests.
- **One process per call.** No daemon or hidden state. What persists (sessions, runs, signals) is
  explicit, versioned, and validated when read.
- **Least authority.** Tools are opt-in, sandboxed to a workspace, and commands are allowlisted.
- **Small, composable requests.** One focused request with a schema is easier to measure and evolve
  than a long open-ended agent run.

## sdlc as first consumer

sdlc runs its whole process through Claude Code agents. sdlc WI-0113 (planned) proposes replacing
parts of it with deterministic commands plus focused inference, for example `sdlc work-item scope` and
`sdlc work-item plan --work-item <ID>`, to cut tokens and tool calls. Each such step is a well-defined
request in sdlc's own request directory, run through llm, with sdlc reporting the outcome (strategy
review accepted, review findings, rework rounds) as quality signals on the run ID. That gives sdlc
the measurements to show whether an llm-backed step beats the agent it replaces, and gives the
optimizer real data from day one.

| sdlc owns | llm owns |
| --- | --- |
| When a step runs, what it may change, how results are committed | Loading, running, and validating the request |
| Prompts, schemas, evaluation sets, and agent definitions for its steps | Variants, run records, signals, budgets, agent loop, tool sandbox |
| Judging quality and reporting it as signals | Storing signals with the run and summarizing them |

sdlc can call llm through the library (`completeRequest`, or the `ILlmProvider` boundary that
`src/types.ts` documents for "consumers such as sdlc"), through the CLI with sdlc's request directory
in `requestDirectories` (already supported), or through `llm agent --agent` for steps that work in a
worktree.

## Where we are

Exists today:

- Structured output validated against caller schemas, with correction retries, on the `claude`
  provider (Claude Code CLI sign-in) and `openrouter`.
- Request bundles from several configured directories, with parameter schemas, validation functions,
  and file materialization.
- Caller-injected tools with bounded tool rounds; chat sessions with a pluggable session store.
- JSON error envelopes on every CLI failure; a fake `claude` CLI so tests never call a provider.

Gaps, checked against the code:

| Gap | Evidence |
| --- | --- |
| No run identity or run records | `LlmResponse` (`src/types.ts`) has status, output, attempt and tool counts, and errors; nothing persists a run. |
| No usage or cost | No token, cost, model, or duration fields anywhere in the response. The claude provider reads only `result` and `structured_output` from the CLI's JSON envelope and drops the rest. |
| No variant identity | Nothing digests the resolved prompt, schema, and settings of a run. |
| No quality signals, evaluation sets, or budgets | Not present. |
| No consumer test double | The fake claude CLI is in `tests/support/` and is not exported. |
| No supported consumption path | `package.json` is `private: true` with `file:../` dependencies; `src/index.ts` exports internals beside the intended API. |
| Agent harness | File tools exist only inline in `tests/live/claude-live.mjs`. |

## Roadmap

Measurement comes first: every run made before run records exist is data the optimizer never sees.

| Phase | Outcome |
| --- | --- |
| 0 (done) | sdlc installed in llm; install defects filed in sdlc (WI-0140, WI-0141, WI-0142, WI-0146 to WI-0149). |
| 1 | Pilot work item through the full sdlc pipeline in llm. |
| 2 | **Measurement foundation:** run ID on every response; usage, cost, model, and duration; run-record schema and local run store; variant digest; `llm runs` listing and summaries. |
| 3 | **Agent harness:** file, edit, and command tools; `llm agent`; named agent definitions; agent rounds recorded as child runs (this replaces a separate trace format); resumable sessions. Can run beside phase 2 except the recording step. |
| 4 | **Quality and evolution:** signals (`llm feedback`), evaluation sets (`llm eval`), named variants and selection policies, promotion, budgets, data policies (digests vs content, retention), and export for external optimizers. |
| 5 | **Consumers:** supported consumption path and stable API, exported scripted provider; first sdlc step backed by llm with signals from sdlc's review; then other domains. |

## Non-goals

- Not an interactive assistant or a replacement for Claude Code as a person's tool.
- No optimizer inside llm; no domain logic, prompts, or schemas for any consumer's process.
- No hosted service or remote telemetry; storage is local unless a consumer plugs in another store.
- No providers for their own sake; a provider is added when a consumer needs it.

## Open questions

- Is cost recorded in the provider's currency only, or normalized with a price table that llm
  maintains per model? Subscription-based `claude` runs have tokens but no marginal price.
- What is the minimum reproducibility a variant promises, given that some providers (the `claude`
  CLI) expose no sampling controls?
- Does the run store stay JSON lines, or does monitoring at scale need an indexed store (for example
  SQLite) behind the same interface?
- Where does the optimizer live: a separate repository that reads exported runs, or an sdlc-style
  process with its own work items?
- How are quality metrics named and typed across consumers so summaries can compare them, without
  llm defining what "quality" means in each domain?
- Does sdlc depend on the llm library (typed, in process) or only on the CLI (process boundary)? That
  decides how much of the API must be semver-stable, and how sdlc pins an llm version across worktrees.
