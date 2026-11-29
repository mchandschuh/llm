---
title: Variant selection policies and promotion
priority: low
---

Vision "Evolve": selection policies (fixed, champion/challenger split, explicit choice per call) and promotion,
keeping every earlier variant's identity so history stays comparable.

- The variants file declares a policy: `fixed` (the default variant) or `split` (weights per variant, e.g. champion
  90 / challenger 10). Selection is deterministic plain code: seedable, and tested for distribution and edge
  weights. An explicit `--variant` always wins.
- The run record notes how the variant was chosen (`explicit`, `fixed`, `split`).
- `llm variant promote <request> <variant>` rewrites the variants file so that variant becomes the default (and
  the split policy, if any, is reset to fixed), printing the before/after digests. Earlier records keep their
  digests; nothing in the run store changes.

Depends on: WI-0038 (adds policy and promotion to its variants file).
Unblocks: none.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
