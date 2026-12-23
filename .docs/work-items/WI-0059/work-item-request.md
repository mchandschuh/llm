---
title: llm runs summary counts the tokens and cost of an agent run twice
priority: medium
authoredBy: sdlc-reviewer WI-0049
fromRepository: llm
---


## Observed need

WI-0049 (branch `WI-0049-agent-child-runs`, reviewed at 5c299b6, not merged when this was written) records one
run record for every round of `llm agent` and one record for the agent run whose `usage` and `cost` are the sums of
its rounds. Its request asks for both ("The agent's own record carries the summed usage and cost of its rounds").
`llm runs summary` adds up every record it selects (`summarizeRuns`, `src/run-summary.ts`, WI-0035_REQ_002), so
the tokens and the cost of an agent run are reported twice.

Reproduced with the fake claude CLI and a temporary run store: one agent run of three rounds whose replies report
500 input tokens, 50 output tokens and 0.875 USD in all. `llm runs summary --by provider --format=json` prints
`runs` 4, input `sum` 1000, output `sum` 100 and `cost.sums.USD` 1.75. The script and its output are
`.claude/.scratch/WI-0049/reviewer-r1-repro.sh` and `reviewer-r1-repro.txt` of the WI-0049 worktree (removed with
the worktree).

Budgets have the same double count. It is already planned in WI-0055 (WI-0055_REQ_008), which marks the agent run's
own record with `aggregatesChildRuns` true in run-record/v5 and leaves such a record out of budget token and cost
spend. WI-0055 does not change `llm runs summary`.

## Required behavior

- `llm runs summary` and `summarizeRuns` count the tokens and the cost of an agent run once.
- A record with `parentRunId` that is not an agent round, such as an evaluator run of `llm eval`, is counted as before.
- The request decides and documents what `runs`, `failures` and the latency percentiles count for an agent run.
  Today the agent record and every round record count as runs, and a round with status `tool_calls_pending` counts as
  a failure (that second point predates WI-0049).
- WI-0035_REQ_002 is amended accordingly, and README.md and SKILL.md describe the result.

This depends on WI-0055, which adds the marker that tells an agent run's own record from other records.

## Scope limits

Do not change how runs are recorded or what budgets count (WI-0055). `llm runs export` keeps writing every record
as stored.

This repository has no guidelines file (`sdlc guidelines show`: `.docs/repository-guidelines.md` does not exist), so
no scope clause is named.
