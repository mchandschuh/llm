---
title: "complete and completeRequest: refuse tags that no run record can hold before the provider is called"
priority: low
authoredBy: sdlc-reviewer WI-0071, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `WI-0071-reviewer-complete-invalid-tags`.

## Observed need

The library calls `complete` and `completeRequest` accept `tags` that no run-record version can hold: every version
requires non-empty tag names and string values. Reproduced on master at f9e589a (v0.7.0) on 2026-12-25 with the scripted
provider and an in-memory run store:

| Call | `tags` | Provider requests | Records | Errors returned |
| --- | --- | --- | --- | --- |
| `complete` | `{ team: 'core' }` | 1 | 1 | none |
| `complete` | `{ '': 'core' }` | 1 | 0 | `SOURCE_RESOLUTION_FAILED`, with status `success` |
| `completeRequest` (`summarize`) | `{ team: 'core' }` | 1 | 1 | none |
| `completeRequest` (`summarize`) | `{ '': 'core' }` | 1 | 0 | `SOURCE_RESOLUTION_FAILED`, and the call resolves |

So the provider is called and paid for, and the run leaves no record. From reading `src/budgets.ts`, which sums the
records of the run store, such a run is then not counted toward a configured budget; that effect was not run.

The CLI refuses an empty `--tag` key already (`src/cli/arguments.ts`), so only library callers are affected. `runAgent`
refuses such tags with `REQUEST_INVALID` before anything is read or called (`isTags` in `src/run-agent.ts`).

## Required behavior

- `complete` and `completeRequest` given `tags` that are not a plain object with non-empty names and string values end
  without calling the provider and report the invalid tags to the caller, the way each reports an invalid `operationId`:
  `complete` returns `input_invalid` with `REQUEST_INVALID`, `completeRequest` rejects with that code.
- The same rule decides for `complete`, `completeRequest` and `runAgent`.
- Valid tags, and calls without tags, behave as they do today.

## Scope limits

- No change to the run-record schemas or to the run stores.
- No change to the CLI's `--tag` handling.

## Guidelines

SCOPE-2 (running requests) and SCOPE-7 (limiting spend, which depends on every paid call being recorded).
