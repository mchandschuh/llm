---
title: Root export pin does not notice a value export that becomes type-only
priority: low
authoredBy: sdlc-reviewer WI-0051
fromRepository: llm
---


## Observed need

Repository llm, work item WI-0051 (branch `WI-0051-curate-public-library-api`, commit eb9c381).
`tests/library-api.test.ts` pins the names the root entry exports, as the TypeScript compiler lists them. It does
not pin which of them exist at run time.

On a temporary copy of the branch, the reviewer changed `export { LlmFailure } from './errors.js';` to
`export type { LlmFailure } from './errors.js';` in `src/index.ts`. All four tests of `tests/library-api.test.ts`
still passed. A consumer that imports `LlmFailure` as a value would then break, although README "Library API" lists
it as stable. The rest of the suite was not run on that copy; the tests that use `LlmFailure` import it from
`src/errors.js`, not from the root entry.

WI-0051 meets its own acceptance criterion, which is stated in terms of names.

## Required behavior

`npm test` fails when a root export that has a run-time value stops having one, or a type-only export gains one.

## Scope limits

- No change to the root export list or to the tiers.
