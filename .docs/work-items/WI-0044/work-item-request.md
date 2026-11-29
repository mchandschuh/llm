---
title: Export runs and signals for external optimizers
priority: low
---

Vision "Export": runs and signals as JSON lines with a published schema, so an external optimizer can read them.
Optimizers live outside llm.

- `llm runs export [same filters as llm runs] [--output <file>]` writes JSON lines, each a schema-versioned
  envelope of either a run record or a signal (schemas/run-export/v1 referencing run-record and signal schemas).
- Export is stable-ordered and read-only. README documents the format and how an optimizer proposes a variant
  (by writing a variants file, as configuration).

Depends on: WI-0036 (exports signals beside runs); WI-0034 (reuses its filter function and the `llm runs` command).
Unblocks: none.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
