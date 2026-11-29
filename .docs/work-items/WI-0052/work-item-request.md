---
title: Export a scripted provider for consumer tests
priority: low
---

Vision principle "Provider-free tests": consumers get an exported scripted provider for their own tests. Today the
fake claude CLI lives in tests/fixtures and is not exported.

- Export from a `llm/testing` subpath a scripted `LlmProvider` whose responses (content, tool calls, decision, usage,
  cost, model) are given as a list or a function of the request, and which records the requests it received.
- Consumers can pass it to `complete`/`completeRequest` and get ordinary responses with run IDs and recorded runs.
- Documented in README with a short sample under samples/, covered by the samples test.

Depends on: WI-0051 (adds the testing subpath to the curated exports); WI-0031 (scripted responses include usage and cost).
Unblocks: WI-0053.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
