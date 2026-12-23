---
title: "budgets: a run that sent nothing to the provider removes the remaining cost, and a cancelled sent request records attempts 0"
priority: medium
authoredBy: sdlc-reviewer WI-0055
fromRepository: llm
---


## Observed need

Repository llm, work item WI-0055 (branch `WI-0055-call-lifecycle-events`, tip 7135b0b before the review commit). This
request applies once WI-0055 is on master.

1. WI-0055_REQ_007 leaves `remainingBudget.costUsd` out when a counted run has no reported USD cost. A run that made no
   provider call records an `unknown` cost, so it counts as such a run, although nothing was spent. One cancelled or
   invalid call therefore removes the remaining cost, and the claude provider's `--max-budget-usd` derived from it, for
   the rest of the budget period. Probe of 2026-12-23 (`.claude/.scratch/WI-0055/reviewer-probe3.mjs` in the WI-0055
   worktree, deleted with the worktree), global budget `maxCostUsd` 1:
   - after one run of 0.25 USD the next provider request carries `{"costUsd":0.75}`;
   - after a further `complete` aborted before the call (status `cancelled`, attempts 0, cost `unknown`) the next
     provider request carries `{}`.

2. A `complete` cancelled while its provider call is in flight records `attempts` 0 and `failedAttempts` 0, although one
   request was handed to the provider (`call-ended` says `attempts` 1). README.md describes `attempts` as "provider
   calls made". The tool-capable path did this before WI-0055; the ordinary path now does it too (WI-0055_REQ_006).

## Required behavior

- A run that made no provider call counts as zero cost for `remainingBudget`, or the owner states that it must not.
  A run whose provider call was made and whose cost is not reported keeps the remaining cost unknown.
- `attempts` of a run record counts every request handed to the provider, a cancelled one included, or README.md states
  that it does not.

## Scope limits

- A missing cost of a call that was made stays missing; llm estimates no cost.
- No change to which runs `maxRuns` counts.

The repository has no guidelines file (`.docs/repository-guidelines.md` is absent on master), so no scope clause
applies.
