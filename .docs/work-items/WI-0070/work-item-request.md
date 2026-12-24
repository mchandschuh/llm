---
title: Let the caller pass a per-call spending limit
priority: high
authoredBy: genadv planning session
fromRepository: genadv
---

## Observed need

A call can be capped (WI-0042_REQ_006), but only from the `budgets` member of `config.json`. A workflow engine that enforces a limit for a whole run (calls, tokens, cost, deadline) knows what is left before each call and has no way to hand that to llm, so one call in flight can overshoot the workflow limit by its whole cost.

## Required behavior

- `complete` and `completeRequest` accept the caller's remaining limit for this call: tokens, cost in USD, and a deadline.
- The effective limit of a call is the smallest of the caller's limit and every configured budget; it reaches the provider request as `remainingBudget` does today.
- A caller limit that is already used up refuses the call before the provider, with the existing budget status and error code.
- Do not build a second budget system: reuse the spend computation and refusal path of WI-0042 and WI-0064.

## Done when

- A call with a caller cost limit below the configured one sends the caller's value to the provider adapter (asserted on a scripted provider request).
- A call with a caller limit of zero makes no provider call and is recorded as refused.
- Without a caller limit, behaviour is unchanged for the existing budget tests.

## Scope limits

- No change to how budgets are declared in configuration.
- No estimate of cost from tokens; an unknown cost stays unknown.

## Dependencies

None.

## Context: existing work to read first

- WI-0042 (budgets, REQ_006 for the per-call cap), WI-0055 (cancellation and unknown outcomes), WI-0064 (the spending code this item extends; complete).

## Guidelines

This repository has no `.docs/repository-guidelines.md` on its primary branch (checked 2026-12-23 with `sdlc guidelines show`), so no scope clause can be named. WI-0068 adds it. The request should be accepted because it is part of the agreed plan to build genadv on llm and langgraph-exec.

## Origin

Written in the genadv repository while planning genadv across llm, langgraph-exec and genadv. Plan key: LLM-2.
