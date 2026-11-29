---
title: Named request variants selected with llm req --variant
priority: medium
---

Vision "Evolve": define a variant as configuration, not code.

- A request bundle may declare named variants (e.g. `<name>.variants.json`, schema in schemas/request-variants/v1):
  each variant overrides any of prompt file, system prompt file, output schema file, provider, model, thinking,
  tools, and limits. One variant is the default; a bundle without the file behaves exactly as today.
- `llm req <name> --variant <variant>` and `CompleteRequestOptions.variant` choose one; an unknown variant name is a
  configuration_error naming the available ones. `--dry-run` shows the chosen variant and its digest.
- The run record carries `variant.name` and the digest of the resolved variant. requests/README.md documents it.

Depends on: WI-0033 (records the variant name); WI-0032 (digest of each resolved variant).
Unblocks: WI-0039, WI-0040, WI-0041.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
