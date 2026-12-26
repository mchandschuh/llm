---
title: llm runs summary --status success reports only the last round's tokens and cost of an agent run
priority: low
authoredBy: sdlc-reviewer WI-0059, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `WI-0059-reviewer-partial-agent-run-selection`.

## Observed need

Found while reviewing WI-0059. A summary takes an agent run's tokens and cost from the round records that the selection
holds. The rounds that asked for tools have status `tool_calls_pending`, while the last round and the agent run's own
record of a run that ended with a final answer have status `success`. A status filter therefore selects only part of a
run.

Reproduced on master at f9e589a (v0.7.0) on 2026-12-25 with `runAgent`, the scripted provider, an in-memory run store and
`summarizeRuns`: one agent run of three rounds that report 100, 150 and 250 input tokens and 0.125, 0.25 and 0.5 USD.

| Records given to `summarizeRuns` | `runs` | input tokens | USD |
| --- | --- | --- | --- |
| all | 4 | 500 | 0.875 |
| those with status `success` | 2 | 250 | 0.5 |

The WI-0059 review saw the same effect with `llm runs summary --by provider --status success`.

A user who asks for the spend of successful runs gets the spend of the last round only. `docs/quality-signals.md`,
section on `llm runs summary`, says that the values come from the round records, and describes a selection that holds
the agent run's own record without any of its rounds (`--status tool_rounds_exhausted`). It does not say that a selection
with some of the rounds counts only those.

## Required behavior

Decide what a record filter or `--limit` that selects part of an agent run counts for that run. Then either

- document it in `docs/quality-signals.md`, with `--status success` as the example, or
- change `llm runs summary` so that the values are those of the decided rule, and document that.

The document also says how a user gets the whole spend of the agent runs that succeeded, or that no filter gives it.

## Scope limits

- No change to how runs are recorded or to what budgets count.
- A summary of a selection that holds all records of an agent run keeps counting its tokens and cost once.

## Guidelines

SCOPE-3 (monitoring runs: summaries with tokens and cost).
