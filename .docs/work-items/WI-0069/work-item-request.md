---
title: "Named requests: opt-in bounded retry and schema correction"
priority: high
authoredBy: genadv planning session
fromRepository: genadv
---

## Observed need

`completeRequest` delegates to the provider exactly once (WI-0018_REQ_003, "Valid input delegates once"), while `complete` retries failed provider calls and corrects output that breaks the output schema. A workflow that runs named requests (the planned `llm.request` node of langgraph-exec, and genadv critics on top of it) therefore gets a hard failure for one malformed answer, or has to build its own retry loop outside llm, where attempts, tokens and cost would not be counted on the run record.

## Required behavior

- Add opt-in limits to a named request (in the bundle defaults, a variant, and `CompleteRequestOptions`): failed provider attempts, and correction rounds for output that does not satisfy the output schema.
- The default stays one provider call, because `llm eval` relies on one call per case.
- Every attempt is counted on the one run record and reported through the call events of WI-0055 and WI-0063.
- When the limits are used up the call rejects with a typed failure that distinguishes provider failure from invalid output.
- An aborted signal stops further attempts.

## Done when

- With the option set, a scripted provider that answers invalid, then valid, yields one successful run whose record counts both attempts and their usage.
- With the option set and only invalid answers, the call rejects with an invalid-output code after exactly the configured rounds.
- Without the option, behaviour and run records are byte-identical to today for the existing tests.
- `llm eval` still makes exactly one call per case unless a case opts in.

## Scope limits

- No change to `complete`.
- No new budget mechanism: the budgets of WI-0042 apply to every attempt.
- The retry limits are variant inputs only if the digest rules of WI-0057 say so; decide and document it.

## Dependencies

None.

## Context: existing work to read first

- WI-0018 (`completeRequest`), WI-0036 (schema-valid signal), WI-0040 (`llm eval`), WI-0042 (budgets), WI-0055 and WI-0063 (call events), WI-0057 (variant digest).

## Changes to earlier requirements

- WI-0018_REQ_003 ("Valid input delegates once"): amend openly through the sdlc amendment process, so that the one-call rule is the default and not an invariant.

## Guidelines

This repository has no `.docs/repository-guidelines.md` on its primary branch (checked 2026-12-23 with `sdlc guidelines show`), so no scope clause can be named. WI-0068 adds it. The request should be accepted because it is part of the agreed plan to build genadv on llm and langgraph-exec.

## Origin

Written in the genadv repository while planning genadv across llm, langgraph-exec and genadv. Plan key: LLM-1.
