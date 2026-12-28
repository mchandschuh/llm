---
title: "docs: say that completeRequest reports an unreadable config.json before it checks the caller limit"
priority: nit
authoredBy: sdlc-reviewer WI-0079
fromRepository: llm
---


## Observed need

Found while reviewing WI-0079 (branch `WI-0079-caller-limit-snapshot`, commit 620f56b, not yet merged when
this was written).

`docs/budgets.md`, in "A caller's limit for one call", gains the sentence "A caller limit that is invalid or used
up refuses the call before the budget configuration is read." The same document says that a `config.json` that
cannot be read makes the call fail with `configuration_error`, and that `completeRequest` rejects with that code.

For a `budgets` value that breaks the rules, the caller limit wins in `complete` and `completeRequest`. For a
`config.json` that is not valid JSON, is a directory, has mode 000 or does not contain an object, it wins in
`complete` only. `completeRequest` (given `requestsDirectory`) rejects with `CONFIGURATION_INVALID` ("The run store
configuration file could not be read" or "... must contain an object") whether the limit is used up, invalid or
absent. `completeRequest` reads `config.json` for the data policy before the budget check (`src/request.ts`,
`resolveDataPolicy` in the `defaultsLoaded` callback).

Observed with a scripted provider by the WI-0079 review. The WI-0079 implementation record lists the invalid-JSON
case as a limitation. The request of WI-0079 said that with a used-up caller limit a call with an unreadable
`config.json` ends as `budget_exceeded`; that holds for `complete`, not for `completeRequest`.

## Required behavior

`docs/budgets.md` says that the caller limit comes before the check of the `budgets` value, and that
`completeRequest` reports a `config.json` that cannot be read, or that does not contain an object, before it
checks the caller limit.

## Scope limits

- Documentation only: no change to the order of the checks, to a status or to an error code.
- Keep the sentences that `tests/budget-caller-limit.test.ts` and `tests/budget-caller-limit-snapshot.test.ts` pin.

## Guidelines

SCOPE-7 (limiting spend).
