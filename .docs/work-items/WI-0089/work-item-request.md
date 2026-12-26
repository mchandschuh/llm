---
title: Unknown keys in a request bundle's defaults.json are ignored, so a misspelled setting has no effect and no error
priority: low
authoredBy: sdlc-reviewer WI-0069, revised by sdlc-claude-entry
fromRepository: llm
---


Replaces draft `llm-WI-0069-reviewer-unknown-defaults-keys`.

## Observed need

Found while reviewing WI-0069; the code was read again on master at f9e589a (v0.7.0). `src/request-directory.ts` parses
`<name>.defaults.json` as an object, and `requestSettings` and `attemptLimits` in `src/request.ts` read the keys they
know. No code was found that refuses another key, `credentials` included.

`requests/README.md`, section "Request defaults and parameter defaults", says: "Unknown top-level settings and
credentials are rejected."

Probe of the WI-0069 review (scripted provider), not run again: a bundle with an output schema whose defaults.json is
`{ "maxCorrectionRound": 2 }` (the final "s" missing) made one provider request and resolved with an answer that fails
the schema, with no error. A misspelled `maxProviderRetries` or `maxCorrectionRounds` silently leaves the request without
retry or correction.

## Required behavior

- Either an unknown top-level key of defaults.json, `credentials` included, is refused with `CONFIGURATION_INVALID` before
  any provider call, as the contract says, with an error that names the file or the request and the key; or the contract
  says that unknown keys are ignored. Refusing is preferred, because it is what the published contract promises.
- The keys in use stay accepted: `parameters`, `dataPolicy`, `provider`, `model`, `thinking`, `maxFailedAttempts`,
  `maxIterations`, `maxProviderRetries` and `maxCorrectionRounds`.
- Every way of resolving a bundle gives the same answer: `completeRequest`, `llm req`, `llm req --dry-run`, `llm eval`, and
  the root export for variant digests that WI-0076 adds.
- A test fails when the chosen behavior is removed.

## Scope limits

- Refusing keys can break an existing bundle, so the work item states which of the two it does.
- The keys of a variants file and of the caller's `settings` are not part of this request.

## Dependencies

Plan after WI-0076, or coordinate with it: its request requires the new export to reject with the error `completeRequest`
gives, and its plan also changes `src/request.ts`.

## Guidelines

SCOPE-1 (configuring requests: request bundles and their defaults).
