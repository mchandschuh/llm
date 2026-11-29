---
title: "Consumer sample: run, feedback, and summary end to end"
priority: low
---

Vision phase 5: the measurement loop a consumer such as sdlc will use, shown working in llm before any consumer
adopts it. (The first sdlc step backed by llm is sdlc's own work item, not filed here.)

- A sample under samples/ with its own request directory: runs a request through `completeRequest` with tags,
  takes the returned run ID, records a consumer quality signal with `recordSignal`, and reads a per-variant summary
  including that metric, all against the scripted provider and a temporary run store.
- README links the sample as the reference consumer flow. The samples test runs it.

Depends on: WI-0037 (summary with quality); WI-0052 (scripted provider for a provider-free run).
Unblocks: none.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
