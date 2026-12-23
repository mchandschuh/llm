---
title: "call-event/v1: the call outcome misleads for tool_calls_pending and for a lost attempt followed by a later failure or abort"
priority: medium
authoredBy: sdlc-reviewer WI-0055
fromRepository: llm
---


## Observed need

Repository llm, work item WI-0055 (branch `WI-0055-call-lifecycle-events`, tip 7135b0b before the review commit). This
request applies once WI-0055 is on master. The code follows WI-0055_REQ_002, which takes the outcome from the call's
last attempt and gives `succeeded` for status `success` only. A consumer reads two cases wrongly.

1. A lost attempt is hidden by what follows it. The first provider call throws (result `unknown`: the provider may have
   performed it). Then either:
   - the retry fails with `CONFIGURATION_INVALID`: `call-ended` has outcome `failed`; or
   - the signal aborts while the observer holds `attempt-started` of the retry: the retry is never handed over, its
     `attempt-ended` has result `failed`, and `call-ended` has outcome `cancelled`. An abort a moment earlier, while the
     observer holds `attempt-ended` of the first attempt, gives outcome `unknown` for the same single provider request.

   In both, one request reached the provider, llm has no answer from it, and `call-ended` does not say `unknown`. The
   `attempt-ended` of the first attempt does. Probes of 2026-12-23: `.claude/.scratch/WI-0055/reviewer-probe.mjs` and
   `reviewer-probe2.mjs` in the WI-0055 worktree (deleted with the worktree).

   The never-handed attempt also has a result, `failed`, whose definition ("rejected with any other `LlmFailure` while
   the signal was not aborted") does not fit it: nothing was rejected and the signal was aborted.

2. A `complete` with `autoInvoke` false that returns `tool_calls_pending` has outcome `failed`, although the provider
   answered and no error occurred. The WI-0055 strategy review raised this as SR-1; the plan kept the rule. README.md
   documents it.

## Required behavior

Ask the owner what `outcome` promises, then make the code, call-event/v1, README.md and SKILL.md agree. For example:
`unknown` whenever the call did not succeed and any attempt handed to the provider has the result `unknown`; a
never-handed attempt changes no outcome; `tool_calls_pending` counts as `succeeded`.

## Scope limits

- No idempotency key, deduplication or provider lookup, and no promise that a call happens exactly once.
- Decide before a consumer depends on the values of call-event/v1; after that a change of meaning needs a new version.

The repository has no guidelines file (`.docs/repository-guidelines.md` is absent on master), so no scope clause
applies.
