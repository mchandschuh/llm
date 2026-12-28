---
title: run-summary/v2 descriptions do not say that an agent run record is left out of tokens and cost
priority: nit
authoredBy: sdlc-reviewer WI-0059
fromRepository: llm
---


## Observed need

Found in repository llm, work item WI-0059 (branch `WI-0059-summary-agent-spend-once`, reviewed at 9cd395a).
WI-0059 makes `summarizeRuns` leave a record marked `aggregatesChildRuns` out of the token sums and means, the
cost sums and `cost.unknownRuns`. Its non-goal `summary-shape-unchanged` forbids writes under
`schemas/run-summary/`, so the published descriptions of `schemas/run-summary/v2/run-summary.schema.json` were not
changed and are now wrong for a group that holds such a record:

- `cost.unknownRuns`: "The number of runs whose cost source is `unknown`; their cost is in no sum."
- the token total `sum`: "The member added over the runs that report it; 0 when none does."
- the token total `mean`: "`sum` divided by the number of runs that report the member; null when none does."

`package.json` ships `schemas/`. The strategy review recorded the same point as SR-2, and the WI-0059
implementation result lists it as a limitation.

## Required behavior

The description strings of the run-summary/v2 schema name the exception for a record marked `aggregatesChildRuns`,
in agreement with README.md "Summarizing runs: `llm runs summary`".

## Scope limits

Change description strings only: no member, constraint, `$id` or schema version changes, and no change to what
`summarizeRuns` computes.

This repository has no guidelines file (`sdlc guidelines show`: `.docs/repository-guidelines.md` does not exist),
so no scope clause is named.
