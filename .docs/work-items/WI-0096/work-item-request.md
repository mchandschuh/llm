---
title: run-record schema descriptions of attempts do not cover a request that was in flight at a cancellation
priority: nit
authoredBy: sdlc-reviewer WI-0064
fromRepository: llm
---


## Observed need

Found in repository llm, work item WI-0064 (branch `WI-0064-budget-unsent-runs`, reviewed at 1e8c3a9).
WI-0064 makes the `attempts` of a run record of `complete` the number of requests handed to the provider
(`src/complete.ts`, `RunContext.handedRequests`). Its non-goal `contracts-unchanged` forbids writes under
`schemas/`, so the description of `attempts` was not changed. It reads, in each of
`schemas/run-record/v1/run-record.schema.json` to `schemas/run-record/v5/run-record.schema.json`:

> "Number of provider calls made: failed attempts plus returned calls."

That no longer holds for a `complete` cancelled while its provider call is in flight: the record has
`attempts` 1 and `failedAttempts` 0 although no call returned (test
`WI-0064-10000000_TC-CANCELLED-IN-FLIGHT-COUNTED` in `tests/budget-provider-calls.test.ts`). `package.json`
ships `schemas/`.

## Required behavior

The `attempts` description of the run-record schemas says that it counts the requests handed to the
provider, one in flight at a cancellation included, in agreement with what WI-0064 implements.

## Scope limits

Change description strings only: no member, constraint, `$id` or schema version changes, and no change to
what a record holds. This applies once WI-0064 is on master.

This repository has no guidelines file (`sdlc guidelines show`: `.docs/repository-guidelines.md` does not
exist), so no scope clause is named.
