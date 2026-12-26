---
title: llm req --format=full states failedAttempts 0 and iterations 1 for a call that made several attempts
priority: low
authoredBy: sdlc-reviewer WI-0069
fromRepository: llm
---


## Observed need

Found while reviewing WI-0069 (repository llm, branch WI-0069-request-retry-and-correction at 03157e4), which gives a
named request the opt-in limits `maxProviderRetries` and `maxCorrectionRounds`.

`responseFromProvider` in `src/cli/request-command.ts` builds the response/v3 envelope with the constants
`failedAttempts: 0` and `iterations: 1`. That was right while a named request made one provider call. With a limit set
it is not.

Probe (fake claude CLI, a bundle with `maxProviderRetries` 1 and `maxCorrectionRounds` 1; the CLI first answers
against the schema, then fails, then answers validly): `llm req claude --format=full` printed `"failedAttempts": 0` and
`"iterations": 1`. The fake CLI was invoked three times, and the run record of the same call has `attempts` 3,
`failedAttempts` 1 and `correctionRetries` 1.

WI-0069 could not change it: its non-goal `no-option-for-eval-or-the-command-line` forbids writes to
`src/cli/request-command.ts`. The planning review of WI-0069 noted it as SR-1.

## Required behavior

For a `llm req` call that made several attempts, the counts of the printed response agree with the run record of the
call, or the documents say what these two members mean for `llm req`. A test fails when the agreement is removed.

## Scope limits

Scope clause SCOPE-2 (running requests). No new response schema version, no option for the limits, and no change to
what a run record holds or to how `llm req` prints a call that rejects.
