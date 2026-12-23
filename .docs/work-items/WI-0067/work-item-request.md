---
title: Type-check the test files in the typecheck gate
priority: low
authoredBy: sdlc-reviewer WI-0060
fromRepository: llm
---


## Observed need

Repository llm, seen in the review of WI-0060. `tsconfig.json` has `"include": ["src/**/*.ts"]`, so
`npm run typecheck` and `npm run build` check nothing under `tests/`, and `npm test` runs the tests with `tsx`,
which does not type-check. A type error in a test file passes every configured gate.

Measured on branch `WI-0060-parameter-files-test-isolation` at commit 3d7a47d, with a temporary configuration that
extends `tsconfig.json` with `rootDir` at the repository root, `noEmit`, and `src/**/*.ts` and `tests/**/*.ts`
included: `tsc` exits 2 with 51 errors in 10 test files (`tests/chat.test.ts` 15, `tests/quality-signals.test.ts` 14,
`tests/llm.test.ts` 11, and seven files with 1 to 3 each). Example:
`tests/agent-session.test.ts(477,84): error TS2339: Property 'record' does not exist on type 'RunStoreEntry'.`
The three test files WI-0060 changes have no error.

## Required behavior

A gate of the repository type-checks the files under `tests/`, and it passes on the primary branch.

## Scope limits

- What the tests assert about the library does not change.
- No change to what the package builds into `dist/`.

The repository has no guidelines file, so no scope clause is named.
