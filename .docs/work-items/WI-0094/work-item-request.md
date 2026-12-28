---
title: llm runs summary and llm runs fail with a stack overflow on very large run stores
priority: nit
authoredBy: sdlc-reviewer WI-0058
fromRepository: llm
---


## Observed need

Found in repository llm, work item WI-0058 (branch `WI-0058-summary-min-max-overflow`, reviewed at e0a9e60).
WI-0058 removes the argument spread from the `min` and `max` of `summarizeRuns`. Two other argument spreads in the CLI
fail in the same way on valid data. WI-0058 did not change them: a non-goal of that work item forbids writes under `src/cli/`.

Reproduced with the built CLI of the branch on a temporary jsonl run store and HOME, Node 24.21.0:

- `src/cli/runs-summary-command.ts` line 72, `signals.push(...await store.readSignals(run.runId))`: with one run that has
  200000 signals, `llm runs summary --by provider` exits 1 with `SOURCE_RESOLUTION_FAILED`,
  "Maximum call stack size exceeded". With the same 200000 signals spread over 4 runs it exits 0.
- `src/cli/runs-command.ts` line 88, `Math.max(...rows.map(...))` in the table of the run list: with 200000 runs,
  `llm runs` exits 1 with "Maximum call stack size exceeded" and prints no table. `llm runs --format jsonl` on the same
  store exits 0.

## Required behavior

`llm runs summary` and the table of `llm runs` handle any number of signals of one run and any number of listed runs:
neither spreads an array whose length grows with the store into the arguments of a function call. Output for the existing
fixtures stays equal.

## Scope limits

No change to run records, signals, run-summary/v2 or the table layout.

This repository has no guidelines file (`sdlc guidelines show`: `.docs/repository-guidelines.md` does not exist),
so no scope clause is named.
