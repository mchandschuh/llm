---
title: Measure, then improve, prompt layout for cache reuse
priority: low
authoredBy: genadv planning session
fromRepository: genadv
---

## Observed need

A review runs several critics over the same contract and candidate, so most of each prompt is shared. Cache read and write tokens are already recorded per run, but nothing shows how much of a request's prompt is reused between calls, and the saving from reordering a prompt is unproven.

## Required behavior

- First a measurement: from existing run records, report cache reads against input tokens per request and variant.
- Only if the measurement shows a material saving: let a request place its stable parts first, and document the effect on the variant digest.

## Done when

- The measurement is reproducible from an export of the run store.
- Any layout change is covered by a test that shows identical prompt content and a recorded decision on the digest.

## Scope limits

- No provider-specific cache control API.

## Dependencies

None.

## Context: existing work to read first

- WI-0026 (`claude` provider), WI-0031 (usage), WI-0035 (summary), WI-0057 (layout changes may affect digests).

## Guidelines

This repository has no `.docs/repository-guidelines.md` on its primary branch (checked 2026-12-23 with `sdlc guidelines show`), so no scope clause can be named. WI-0068 adds it. The request should be accepted because it is part of the agreed plan to build genadv on llm and langgraph-exec.

## Origin

Written in the genadv repository while planning genadv across llm, langgraph-exec and genadv. Plan key: LLM-6.
