---
title: Curate the public library API and document stability tiers
priority: medium
---

Vision gap: "No supported consumption path": src/index.ts exports internals (normalizeRequest, prompt composers,
OpenRouterHttpProjection, ...) beside the intended API, and nothing says what is stable.

- Decide and document (README "Library API") the public surface consumers such as sdlc may depend on, in tiers:
  stable (semver-governed), experimental, and internal. Internal symbols move off the root export (a separate
  subpath such as `llm/internal` if tests or samples still need them).
- Add a test that pins the root export list so an accidental addition or removal fails `npm test`.
- Out of scope, needs a user decision first: making the package installable outside sibling checkouts
  (`private: true`, `file:../nodejs-common`, `file:../json-schema-authoring` dependencies) and whether sdlc uses
  the library or only the CLI (vision open question). Record that as a follow-up, do not change it.

Depends on: none.
Unblocks: WI-0052 (adds a testing subpath to the curated exports), WI-0053.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
