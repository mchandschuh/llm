---
title: "Data policies: per-request content storage and run-store retention"
priority: low
---

Vision principle "Data stays where the person wants it": records store digests by default; content storage is a
per-request policy; retention and redaction are configuration.

- A request bundle (or config, per request name) may set `dataPolicy: { storeContent: none|inputs|outputs|all }`.
  With content enabled, the run record's optional content fields hold the parameters and/or output. Default `none`.
- `llm runs prune --older-than <duration> [--dry-run]` removes records and signals older than the cutoff from the
  default JSONL store, reporting counts; config may set a default retention that `prune` uses.
- Redaction: a request may list parameter names that are never stored even when inputs are stored.

Depends on: WI-0033 (adds content fields' population and retention to its store); WI-0034 (`prune` is a
subcommand of its `llm runs` command).
Unblocks: none.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
