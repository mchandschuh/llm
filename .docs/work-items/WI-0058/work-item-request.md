---
title: "summarizeRuns: Math.min/Math.max spread overflows the stack for a metric with very many signals"
priority: nit
authoredBy: sdlc-reviewer WI-0037
fromRepository: llm
---


## Observed need

Repository `llm`, work item WI-0037 (review round 1). `metricsOf` in `src/run-summary.ts` computes the per-metric `min` and
`max` with `Math.min(...values)` and `Math.max(...values)`, where `values` holds every signal value of one metric in one
group. A spread of a very large array exceeds the engine's argument limit: in the reviewer's Node, `Math.min(...a)` for an
array of 200000 numbers throws `RangeError: Maximum call stack size exceeded`. `llm runs summary` and `summarizeRuns` would
then fail for a store whose group holds on the order of 10^5 or more signals of one metric, although the data is valid.
Nothing in WI-0037's tests reaches this size, and typical local stores are far smaller.

## Required behavior

`summarizeRuns` computes `min` and `max` of the signal values without spreading them into function arguments (for example
with one loop or `reduce`), so the result is identical for every size. The outputs for the existing fixtures stay equal.

## Scope limits

Only `src/run-summary.ts` and a test in a new file. No change to run-summary/v2, `llm runs summary` output, or any other
behavior.
