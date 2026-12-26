---
title: "budgets: send the provider the caller limit as it was checked, and state which refusal wins over a broken configuration"
priority: low
authoredBy: sdlc-reviewer WI-0070, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `WI-0070-reviewer-caller-limit-snapshot`.

## Observed need

Found while reviewing WI-0070, which is now on master. The code was read again on master at f9e589a (v0.7.0).

1. `checkBudgets` in `src/budgets.ts` checks the caller's `remainingBudget` object (`checkCallerLimit`) before the spend
   is read, and reads the same object again after that read (`withCallerLimit`) to build the value the provider
   receives. A caller that changes the object while the call is running, for example one that keeps a single "remaining"
   object for concurrent calls, sends the provider values that were never checked.

   Observed in the WI-0070 review at dacdd00, not run again: with a scripted provider, a budget with `period` `1d` and
   `maxTokens` 100, a run store whose read takes 20 ms and the limit `{ costUsd: 0.5, tokens: 10 }`, the caller set
   `costUsd` to -1 and `tokens` to 0 after 5 ms. The call ended with status `success`, and the provider request carried
   `remainingBudget` `{"tokens":0,"costUsd":-1}`. The wait between the two reads exists only when a budget with a spend
   limit applies.
2. `docs/budgets.md` says that a `budgets` value that breaks the rules, or a `config.json` that cannot be read, makes the
   call fail with `configuration_error`. With a used-up caller limit such a call ends as `budget_exceeded`, because the
   caller's limit is checked first. The section "A caller's limit for one call" does not say so.

## Required behavior

- The values that reach the provider request are the values that were checked: a change to the caller's object, or to its
  `deadline`, after the call started has no effect on the call.
- `docs/budgets.md` states that a caller limit that is invalid or used up refuses the call before the budget
  configuration is read.
- A test changes the object, and its `deadline`, during the read of the run store and fails when the first point is
  undone.

## Scope limits

- No change to which limits are refused, to their status or error code, or to how budgets are declared or spend is
  computed.
- No change to a schema or a provider adapter.

## Guidelines

SCOPE-7 (limiting spend).
