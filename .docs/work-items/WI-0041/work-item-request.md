---
title: "Evaluator requests: LLM-judge graders for evaluation sets"
priority: low
---

Vision: "An evaluator can itself be a request (an LLM judge), whose own runs are recorded and measured."

- An eval case may name an evaluator request (from the configured request directories) as its grader, with a
  parameter mapping from the case and the evaluated output. The evaluator's output schema must yield a numeric
  score (and optional rationale); a mismatch is a configuration_error before any run.
- The evaluator run is an ordinary recorded run whose `parentRunId` is the evaluated run; its score is recorded as a
  signal on the evaluated run with source `evaluator` and `sourceId` the evaluator run ID.
- No evaluator prompts ship with llm beyond a test fixture.

Depends on: WI-0040 (extends its graders).
Unblocks: none.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
