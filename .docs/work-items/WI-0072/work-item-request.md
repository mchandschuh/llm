---
title: Structured answers and variants for named agents
priority: medium
authoredBy: genadv planning session
fromRepository: genadv
dependsOn:
  - WI-0071
---

## Observed need

A named request has an output schema, variants and a variant digest; a named agent has none of them. A tool-using critic (one that reads files or runs tests before it reports findings) therefore returns free text, and the record of its run cannot say which version of its prompt and settings produced it. Without that, agent-based critics cannot be validated, compared or promoted the way one-shot critics can.

## Required behavior

- An agent definition may declare an output schema; the final answer is validated against it, with the same typed failure as a named request.
- An agent definition may declare named variants (prompt, tools, model, thinking, limits) with the selection rules named requests use.
- Every run record of an agent run carries the variant name and digest.

## Done when

- A scripted tool-using agent returns findings that validate against its schema; an invalid final answer is a typed failure, not a success.
- Editing the agent's prompt changes the digest on the run record; an unrelated edit does not.
- `llm runs --variant` selects agent runs by that digest.

## Scope limits

- No evaluation harness for agents in this item.

## Dependencies

- WI-0071 (Agent library API with injected stores and a live transcript observer): same repository; declared in this request's `dependsOn`.

## Context: existing work to read first

- WI-0032 and WI-0057 (variant digest), WI-0038 (variants), WI-0048 (agent definitions), WI-0049 (child runs).

## Guidelines

This repository has no `.docs/repository-guidelines.md` on its primary branch (checked 2026-12-23 with `sdlc guidelines show`), so no scope clause can be named. WI-0068 adds it. The request should be accepted because it is part of the agreed plan to build genadv on llm and langgraph-exec.

## Origin

Written in the genadv repository while planning genadv across llm, langgraph-exec and genadv. Plan key: LLM-5.
