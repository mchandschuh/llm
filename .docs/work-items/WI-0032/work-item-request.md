---
title: Variant digest of a request's resolved inputs, with llm req --dry-run
priority: urgent
---

Vision concept "Variant": a stable identity for one concrete configuration of a request, so two runs with the same
digest were asked the same question in the same way. Nothing computes this today.

- A library function computes the variant digest (SHA-256 over a canonical serialization) of the resolved inputs
  that define how a request is asked: resolved prompt template text (before parameter substitution), system
  prompt, output schema, provider, model, thinking level, tool definitions, and limits (maxFailedAttempts,
  maxIterations, tool-round limits). Parameter values are NOT part of the variant; they are inputs.
- Canonicalization is documented and deterministic (key order, whitespace of JSON, file encoding); the same
  bundle and settings always give the same digest, and changing any listed input changes it. Tests pin this.
- `llm req <name> --dry-run [params]` resolves the request without calling the provider and prints the resolved
  variant (its fields and digest) as JSON, and exits 0; parameter validation still runs and still fails.
- Exported from src/index.ts.

Depends on: none.
Unblocks: WI-0033 (run records carry the digest), WI-0038 (named variants), and transitively everything built on
the run store.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
