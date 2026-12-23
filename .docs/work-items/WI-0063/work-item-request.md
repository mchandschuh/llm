---
title: "call-event/v1: the call outcome misleads for tool_calls_pending and for a lost attempt followed by a later failure or abort"
priority: medium
authoredBy: sdlc-reviewer WI-0055
fromRepository: llm
---


## Observed need

The code follows WI-0055_REQ_002, which takes a call's outcome from its last attempt and gives `succeeded` for status
`success` only. A consumer reads two cases wrongly.

1. A lost attempt is hidden by what follows it. The first provider call throws (result `unknown`: the provider may have
   performed it). Then the retry fails with `CONFIGURATION_INVALID` (outcome `failed`), or the signal aborts while the
   observer holds `attempt-started` of the retry (outcome `cancelled`). In both, one request reached the provider, llm
   has no answer from it, and `call-ended` does not say `unknown`.
2. A `complete` with `autoInvoke` false that returns `tool_calls_pending` has outcome `failed`, although the provider
   answered and no error occurred.

## Owner decision, 2026-12-23

The owner delegated this decision to an Opus agent ("Run an opus subagent to decide this."). Its decision:

`outcome` says whether the caller got what the call was for and, if not, whether llm can rule out that a provider
performed an attempt whose answer the caller does not have. The first rule that applies decides:

1. `succeeded`: `complete` returns status `success` or `tool_calls_pending`, or `completeRequest` resolves.
2. `unknown`: any attempt of the call has the result `unknown`, whatever attempts follow it and whatever the status is.
3. `cancelled`: the call ends with status `cancelled`.
4. `failed`: everything else, including a call that ended before its first attempt.

`succeeded` does not say that every attempt was answered; an earlier lost attempt shows only in its own
`attempt-ended` with result `unknown`.

An attempt that is never handed over (the signal aborts while the observer holds `attempt-started`) keeps the result
`failed` and never changes the outcome. `failed` means that the attempt gave no usable answer and llm is not in doubt
about it: the provider rejected with an `LlmFailure` other than `PROVIDER_REQUEST_FAILED` while the signal was not
aborted, or the attempt was never handed over. `failed` alone does not say whether a request was sent.

call-event/v1 changes in place: no enum value, member or `$id` changes, only descriptions and the outcome rule.
call-event/v1 is in tag `0.6.0`, so README.md states that at that tag the earlier rule applies (the last attempt
decides, and `tool_calls_pending` is `failed`). The decision rests on the events being experimental and on no reader of
them being found on the owner's machine; GitHub releases, forks and other machines were not checked.

## Required behavior

Make the code, call-event/v1, README.md, SKILL.md and the requirement agree with the decision. This amends
WI-0055_REQ_002.

## Scope limits

- No idempotency key, deduplication or provider lookup, and no promise that a call happens exactly once.
- No new result or outcome value.

The repository has no guidelines file (`.docs/repository-guidelines.md` is absent on master), so no scope clause
applies.
