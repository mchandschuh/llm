---
title: Find and total runs by operation
priority: low
authoredBy: genadv planning session
fromRepository: genadv
---

## Observed need

A workflow run makes many llm calls and gives each the same `operationId` (WI-0055). `llm runs` and `llm runs summary` cannot filter or group by it, so the cost of one workflow run can be totalled only through tags, which every caller must remember to set.

## Required behavior

- `llm runs`, `llm runs summary`, `llm runs export` and `selectRuns` accept an operation filter; `summary` can group by operation.
- A record that aggregates child runs is not counted twice (WI-0059).

## Done when

- Runs of two operations in one store are listed and totalled separately.
- An agent run with child rounds under one operation is totalled once.

## Scope limits

- Optional: tags already cover the need. File it; schedule it only when a consumer asks.

## Dependencies

None.

## Context: existing work to read first

- WI-0034 (filters), WI-0035 (summary), WI-0055 (`operationId`), WI-0059 (no double counting).

## Guidelines

This repository has no `.docs/repository-guidelines.md` on its primary branch (checked 2026-12-23 with `sdlc guidelines show`), so no scope clause can be named. WI-0068 adds it. The request should be accepted because it is part of the agreed plan to build genadv on llm and langgraph-exec.

## Origin

Written in the genadv repository while planning genadv across llm, langgraph-exec and genadv. Plan key: LLM-3.
