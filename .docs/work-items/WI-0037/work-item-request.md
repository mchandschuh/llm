---
title: Quality signals in llm runs show and llm runs summary
priority: low
---

Vision "Monitor": summaries include quality.

- `llm runs show <id>` includes the run's signals, in recorded order.
- `llm runs` gains `--metric <name>[<op><value>]` to filter runs by a signal.
- `llm runs summary` adds, per metric present in the group: signal count, mean, min, max, and the share of runs
  with at least one signal for that metric. schemas/run-summary gets a new version for this.

Depends on: WI-0035 (extends its output and schema); WI-0036 (reads signals).
Unblocks: WI-0053.

Common non-goals and constraints (all items in the vision series):
- `npm test` never starts the real `claude` CLI or calls a provider; tests use tests/fixtures/fake-claude.mjs and the guard in tests/support/claude-guard.ts. Live checks stay behind `npm run test:live:*`.
- No new providers. No optimizer and no consumer domain logic (sdlc, finance, personal) in llm.
- Every new persisted or emitted shape gets a versioned JSON Schema under schemas/; a changed shape is a new schema version.
- Storage is local by default; nothing is sent anywhere except to the chosen provider. Run records store digests, not content, unless a data policy says otherwise. No daemon: one process per call.
- README.md, SKILL.md and requests/README.md describe behavior as implemented; update them in the same item when user-visible behavior changes.
- Source: .docs/vision.md. Dependencies below are code dependencies; copy them into `dependsOn` exactly. Shared files (src/types.ts, src/index.ts, README.md, src/cli/help.ts) are merge concerns, not dependencies.
